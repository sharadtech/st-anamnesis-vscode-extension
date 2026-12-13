import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/**
 * Credential sets handed to AI agents as private env files instead of plaintext tool results.
 *
 * `get_credentials` (anamnesis-credentials MCP) decrypts a set inside the extension and writes it to
 * `~/.anamnesis/credentials/<set-slug>.env` (folder 0700, files 0600). The agent only gets the file path and
 * the variable names, and loads the values in its own commands (`set -a; . <file>; set +a; …`), so the
 * values do not enter the conversation, the model provider or the chat history.
 *
 * Files expire (manifest `.manifest.json`): every IDE sweeps expired and unknown files every minute and on
 * start, and deletes the files it wrote when it shuts down.
 *
 * No `vscode` import: unit tested with a throwaway HOME.
 */

export interface ExportEntry {
  key: string;
  type: "text" | "password";
  value: string;
}

export interface ExportWriter {
  /** Gateway app id (vscode, cursor, …). */
  app: string;
  pid: number;
}

export interface ExportedVariable {
  key: string;
  /** Environment variable set by the env file (for multi-line values: `<NAME>_FILE`, a path). */
  variable: string;
  type: "text" | "password";
  /** Multi-line value: the file holding it (the variable contains this path). */
  file?: string;
}

export interface ExportResult {
  file: string;
  expiresAt: string;
  variables: ExportedVariable[];
}

interface ManifestEntry {
  set: string;
  expiresAt: string;
  app: string;
  pid: number;
  /** Side files (multi-line values), basenames. */
  sideFiles: string[];
}

interface Manifest {
  files: Record<string, ManifestEntry>;
}

export const DEFAULT_EXPORT_TTL_MINUTES = 15;
const MANIFEST = ".manifest.json";
const LOCK = ".lock";
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 5_000;
/** Temp files younger than this are an export in progress, not leftovers. */
const TMP_GRACE_MS = 60_000;

export function credentialsDir(): string {
  return path.join(os.homedir(), ".anamnesis", "credentials");
}

/** `MAILING-SERVER` -> `mailing-server`. */
export function setSlug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "credentials"
  );
}

const upperName = (s: string) =>
  s
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

/** `MAILING-SERVER` + `smtp password` -> `MAILING_SERVER_SMTP_PASSWORD` (leading digit -> `_`). */
export function variableName(setName: string, key: string): string {
  const name = [upperName(setName) || "CREDENTIALS", upperName(key) || "VALUE"].join("_");
  return /^[0-9]/.test(name) ? `_${name}` : name;
}

/** Single-quoted for POSIX shells and dotenv: no expansion; `'` becomes `'\''`. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const isMultiline = (v: string) => /[\r\n]/.test(v);
/** Text safe for a `#` comment line. */
const commentSafe = (s: string) => s.replace(/[\r\n\u0000-\u001f]+/g, " ");

function ensureDir(): string {
  const dir = credentialsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best effort */
  }
  return dir;
}

function writeAtomic(file: string, text: string): void {
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, text, { encoding: "utf-8", mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Cross-process mutex (mkdir is atomic) around manifest read-modify-write. */
function withLock<T>(fn: () => T): T {
  const lock = path.join(ensureDir(), LOCK);
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) throw new Error("Anamnesis credentials folder is busy. Try again.");
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

function readManifest(): Manifest {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(credentialsDir(), MANIFEST), "utf-8")) as Manifest;
    return m && typeof m.files === "object" && m.files ? m : { files: {} };
  } catch {
    return { files: {} };
  }
}

const writeManifest = (m: Manifest) => writeAtomic(path.join(credentialsDir(), MANIFEST), JSON.stringify(m, null, 2));

const removeQuietly = (file: string): boolean => {
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
};

/** Env file basename for a set: `<slug>.env`, or `<slug>-<hash>.env` when another set already uses the slug. */
function envFileFor(manifest: Manifest, setName: string): string {
  const base = `${setSlug(setName)}.env`;
  const owner = manifest.files[base];
  if (!owner || owner.set === setName) return base;
  const hash = crypto.createHash("sha256").update(setName).digest("hex").slice(0, 6);
  return `${setSlug(setName)}-${hash}.env`;
}

/** The env file text and side files for a set (exported for tests). */
export function formatEnvFile(
  setName: string,
  entries: ExportEntry[],
  dir: string,
  envBase: string,
  writtenAt: Date,
  expiresAt: Date
): { text: string; variables: ExportedVariable[]; sideFiles: { base: string; value: string }[] } {
  const used = new Set<string>();
  const unique = (name: string) => {
    let n = name;
    for (let i = 2; used.has(n); i++) n = `${name}_${i}`;
    used.add(n);
    return n;
  };
  const stem = envBase.replace(/\.env$/, "");
  const lines = [
    `# Anamnesis credential set "${commentSafe(setName)}" - written ${writtenAt.toISOString()}, deleted after ${expiresAt.toISOString()}.`,
    `# Load it only inside the command that needs it:  set -a; . ${shellQuote(path.join(dir, envBase))}; set +a; <command>`,
    "# Do not open, print or copy this file.",
  ];
  const variables: ExportedVariable[] = [];
  const sideFiles: { base: string; value: string }[] = [];
  for (const e of entries) {
    const base = variableName(setName, e.key);
    if (isMultiline(e.value)) {
      const variable = unique(`${base}_FILE`);
      const sideBase = `${stem}.${variable.replace(/_FILE$/, "")}`;
      const sidePath = path.join(dir, sideBase);
      sideFiles.push({ base: sideBase, value: e.value });
      lines.push(`${variable}=${shellQuote(sidePath)}`);
      variables.push({ key: e.key, variable, type: e.type, file: sidePath });
    } else {
      const variable = unique(base);
      lines.push(`${variable}=${shellQuote(e.value)}`);
      variables.push({ key: e.key, variable, type: e.type });
    }
  }
  return { text: lines.join("\n") + "\n", variables, sideFiles };
}

/** Writes (or rewrites) a set's env file and side files, and (re)sets its expiry. */
export function exportCredentialSet(opts: {
  setName: string;
  entries: ExportEntry[];
  ttlMinutes: number;
  writer: ExportWriter;
  now?: number;
}): ExportResult {
  const ttl = Math.min(1440, Math.max(1, Math.round(Number(opts.ttlMinutes) || DEFAULT_EXPORT_TTL_MINUTES)));
  const now = new Date(opts.now ?? Date.now());
  const expires = new Date(now.getTime() + ttl * 60_000);
  return withLock(() => {
    const dir = credentialsDir();
    const manifest = readManifest();
    const envBase = envFileFor(manifest, opts.setName);
    const formatted = formatEnvFile(opts.setName, opts.entries, dir, envBase, now, expires);
    // Side files first, so the env file never points at a missing file.
    for (const s of formatted.sideFiles) writeAtomic(path.join(dir, s.base), s.value);
    writeAtomic(path.join(dir, envBase), formatted.text);
    const keep = new Set(formatted.sideFiles.map((s) => s.base));
    for (const old of manifest.files[envBase]?.sideFiles ?? []) if (!keep.has(old)) removeQuietly(path.join(dir, old));
    manifest.files[envBase] = {
      set: opts.setName,
      expiresAt: expires.toISOString(),
      app: opts.writer.app,
      pid: opts.writer.pid,
      sideFiles: [...keep],
    };
    writeManifest(manifest);
    return { file: path.join(dir, envBase), expiresAt: expires.toISOString(), variables: formatted.variables };
  });
}

function deleteWhere(pred: (base: string, e: ManifestEntry) => boolean, dropUnknown: boolean): string[] {
  const dir = credentialsDir();
  if (!fs.existsSync(dir)) return [];
  return withLock(() => {
    const manifest = readManifest();
    const deleted: string[] = [];
    for (const [base, e] of Object.entries(manifest.files)) {
      if (!pred(base, e)) continue;
      for (const f of [base, ...(e.sideFiles ?? [])]) if (removeQuietly(path.join(dir, f))) deleted.push(f);
      delete manifest.files[base];
    }
    if (dropUnknown) {
      const known = new Set<string>([MANIFEST, LOCK]);
      for (const [base, e] of Object.entries(manifest.files)) [base, ...(e.sideFiles ?? [])].forEach((f) => known.add(f));
      for (const f of fs.readdirSync(dir)) {
        if (known.has(f)) continue;
        const full = path.join(dir, f);
        try {
          const st = fs.lstatSync(full);
          // Wall clock: a temp file this young is a write in progress in another window.
          if (f.endsWith(".tmp") && Date.now() - st.mtimeMs < TMP_GRACE_MS) continue;
          if (st.isDirectory()) continue;
        } catch {
          continue;
        }
        if (removeQuietly(full)) deleted.push(f);
      }
    }
    writeManifest(manifest);
    return deleted;
  });
}

/** Deletes expired files, and files the manifest does not know (left behind by a crash). Returns basenames. */
export function sweepExpired(now = Date.now()): string[] {
  return deleteWhere((_b, e) => !(Date.parse(e.expiresAt) > now), true);
}

/** Deletes the files this process wrote (IDE shutdown). */
export function deleteOwnExports(writer: Pick<ExportWriter, "pid">): string[] {
  return deleteWhere((_b, e) => e.pid === writer.pid, false);
}

/** Deletes every exported file (command "Delete Exported Credentials Now"). */
export function deleteAllExports(): string[] {
  return deleteWhere(() => true, true);
}

/** Current exports (for status / the Account panel). */
export function listExports(): { file: string; set: string; expiresAt: string }[] {
  const dir = credentialsDir();
  return Object.entries(readManifest().files).map(([base, e]) => ({ file: path.join(dir, base), set: e.set, expiresAt: e.expiresAt }));
}
