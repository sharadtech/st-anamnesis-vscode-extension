import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import {
  credentialsDir,
  deleteAllExports,
  deleteOwnExports,
  exportCredentialSet,
  listExports,
  setSlug,
  shellQuote,
  sweepExpired,
  variableName,
} from "../src/credentialsExport";

// test/run.js gives this file a throwaway HOME, so ~/.anamnesis/credentials is private to the test.
const writer = { app: "vscode", pid: 4242 };
const NASTY = [
  `it's`,
  `$HOME and $(echo pwned) and \`whoami\``,
  `back\\slash "double" !bang`,
  `  spaces  `,
  `ünïcødé ✓`,
  ``,
];

test("names: set slug, variable names with the set prefix, leading digit, empty parts", () => {
  assert.equal(setSlug("MAILING-SERVER"), "mailing-server");
  assert.equal(setSlug("STJenkins"), "stjenkins");
  assert.equal(setSlug("  Prod DB (eu) "), "prod-db-eu");
  assert.equal(setSlug("***"), "credentials");
  assert.equal(variableName("MAILING-SERVER", "password"), "MAILING_SERVER_PASSWORD");
  assert.equal(variableName("STJenkins", "slave-0-ip-address"), "STJENKINS_SLAVE_0_IP_ADDRESS");
  assert.equal(variableName("1st set", "user name"), "_1ST_SET_USER_NAME");
  assert.equal(variableName("x", "***"), "X_VALUE");
  assert.equal(shellQuote(`a'b`), `'a'\\''b'`);
});

test("export: env file 0600 in a 0700 folder, no values in the result, collisions get suffixes", () => {
  const r = exportCredentialSet({
    setName: "MAILING-SERVER",
    entries: [
      { key: "host", type: "text", value: "mail.example.com" },
      { key: "password", type: "password", value: "p@ss'word" },
      { key: "PASSWORD", type: "password", value: "second" },
    ],
    ttlMinutes: 15,
    writer,
    now: Date.parse("2026-12-13T10:15:00Z"),
  });
  assert.equal(r.file, path.join(credentialsDir(), "mailing-server.env"));
  assert.equal(r.expiresAt, "2026-12-13T10:30:00.000Z");
  assert.deepEqual(
    r.variables.map((v) => v.variable),
    ["MAILING_SERVER_HOST", "MAILING_SERVER_PASSWORD", "MAILING_SERVER_PASSWORD_2"]
  );
  assert.ok(!JSON.stringify(r).includes("p@ss"), "the result carries no values");
  assert.equal(fs.statSync(credentialsDir()).mode & 0o777, 0o700);
  assert.equal(fs.statSync(r.file).mode & 0o777, 0o600);
  const text = fs.readFileSync(r.file, "utf-8");
  assert.match(text, /^# Anamnesis credential set "MAILING-SERVER"/);
  assert.match(text, /^MAILING_SERVER_PASSWORD='p@ss'\\''word'$/m);
  deleteAllExports();
});

test("export: nasty values survive `source` in bash and zsh byte for byte; multi-line values go to side files", () => {
  const multi = "-----BEGIN KEY-----\nabc\n'def'\n-----END KEY-----\n";
  const entries = [
    ...NASTY.map((value, i) => ({ key: `v${i}`, type: "password" as const, value })),
    { key: "ssh key", type: "password" as const, value: multi },
  ];
  const r = exportCredentialSet({ setName: "Nasty", entries, ttlMinutes: 5, writer });
  const side = r.variables.find((v) => v.key === "ssh key")!;
  assert.equal(side.variable, "NASTY_SSH_KEY_FILE");
  assert.equal(side.file, path.join(credentialsDir(), "nasty.NASTY_SSH_KEY"));
  assert.equal(fs.readFileSync(side.file!, "utf-8"), multi);
  assert.equal(fs.statSync(side.file!).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(r.file, "utf-8").includes("BEGIN KEY"), "multi-line value is not in the env file");

  // Each shell loads the file and prints every variable NUL-separated (with no `env` in sight).
  const names = r.variables.map((v) => v.variable);
  const script = `set -a; . ${shellQuote(r.file)}; set +a; for n in ${names.join(" ")}; do eval "printf '%s\\0' \\"\\$$n\\""; done`;
  for (const shell of ["/bin/bash", "/bin/zsh"]) {
    if (!fs.existsSync(shell)) continue;
    const out = spawnSync(shell, ["-c", script], { encoding: "utf-8" });
    assert.equal(out.status, 0, `${shell}: ${out.stderr}`);
    const got = out.stdout.split("\0").slice(0, -1);
    // Exact equality also proves `$HOME`, `$(…)` and backticks were not expanded.
    assert.deepEqual(got, [...NASTY, side.file], `${shell} reads the values back exactly`);
  }
  deleteAllExports();
});

test("re-export rewrites the file, resets the expiry, drops old side files; two sets with one slug stay apart", () => {
  const t0 = Date.parse("2026-12-13T10:00:00Z");
  const a = exportCredentialSet({ setName: "Db", entries: [{ key: "k", type: "text", value: "a\nb" }], ttlMinutes: 10, writer, now: t0 });
  const sideFile = a.variables[0].file!;
  assert.ok(fs.existsSync(sideFile));
  const b = exportCredentialSet({ setName: "Db", entries: [{ key: "k", type: "text", value: "single" }], ttlMinutes: 10, writer, now: t0 + 5 * 60_000 });
  assert.equal(b.file, a.file);
  assert.equal(b.expiresAt, "2026-12-13T10:15:00.000Z");
  assert.ok(!fs.existsSync(sideFile), "the old side file is removed");
  assert.match(fs.readFileSync(b.file, "utf-8"), /^DB_K='single'$/m);

  const other = exportCredentialSet({ setName: "DB", entries: [{ key: "k", type: "text", value: "x" }], ttlMinutes: 10, writer, now: t0 });
  assert.notEqual(other.file, b.file, "a different set with the same slug gets its own file");
  assert.match(path.basename(other.file), /^db-[0-9a-f]{6}\.env$/);
  assert.equal(listExports().length, 2);
  deleteAllExports();
});

test("expiry: sweep deletes expired files and crash leftovers, keeps live ones and fresh temp files", () => {
  const t0 = Date.parse("2026-12-13T10:00:00Z");
  const short = exportCredentialSet({ setName: "Short", entries: [{ key: "k", type: "text", value: "1" }], ttlMinutes: 1, writer, now: t0 });
  const long = exportCredentialSet({ setName: "Long", entries: [{ key: "k", type: "text", value: "2\n3" }], ttlMinutes: 60, writer, now: t0 });
  const stray = path.join(credentialsDir(), "left-behind.env");
  fs.writeFileSync(stray, "X='y'\n", { mode: 0o600 });
  const tmp = path.join(credentialsDir(), ".x.env.1.2.tmp");
  fs.writeFileSync(tmp, "", { mode: 0o600 });

  const deleted = sweepExpired(t0 + 2 * 60_000).sort();
  assert.deepEqual(deleted, ["left-behind.env", "short.env"]);
  assert.ok(!fs.existsSync(short.file));
  assert.ok(fs.existsSync(long.file) && fs.existsSync(long.variables[0].file!));
  assert.ok(fs.existsSync(tmp), "a temp file of a write in progress is kept");

  // After the TTL the side file goes too.
  assert.deepEqual(sweepExpired(t0 + 61 * 60_000).sort(), ["long.LONG_K", "long.env"]);
  fs.rmSync(tmp, { force: true });
});

test("shutdown deletes only this process's files; delete-all empties the folder", () => {
  deleteAllExports();
  exportCredentialSet({ setName: "Mine", entries: [{ key: "k", type: "text", value: "1" }], ttlMinutes: 15, writer });
  const theirs = exportCredentialSet({ setName: "Theirs", entries: [{ key: "k", type: "text", value: "2" }], ttlMinutes: 15, writer: { app: "cursor", pid: 9999 } });
  assert.deepEqual(deleteOwnExports(writer), ["mine.env"]);
  assert.ok(fs.existsSync(theirs.file));
  assert.deepEqual(deleteAllExports(), ["theirs.env"]);
  assert.deepEqual(
    fs.readdirSync(credentialsDir()).filter((f) => !f.startsWith(".")),
    []
  );
});

test("skill: get_credentials never returns values; how to load the file; what never to do", async () => {
  const { skillContent } = await import("../src/aiTools");
  const s = skillContent("https://example.test");
  assert.match(s, /\*\*It never returns the values\*\*/);
  assert.match(s, /set -a; \. '<file>'; set \+a;/);
  assert.match(s, /Never run `env`, `printenv`, `set` or `declare -p`/);
  assert.match(s, /no `curl -v`/);
  assert.match(s, /ask the user to do that\s+step/);
  assert.ok(!/return key\/value pairs/.test(s), "the old 'returns key/value pairs' wording is gone");
});
