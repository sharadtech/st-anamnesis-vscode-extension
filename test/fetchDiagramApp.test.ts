/** scripts/fetch-diagram-app.mjs: what it refuses, and that the old copy stays then. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "crypto";
import * as fs from "fs";
import * as http from "http";
import * as os from "os";
import * as path from "path";
import { pathToFileURL } from "url";
import { gzipSync } from "zlib";

const PACKAGE = "@sharadtech/st-tech-arc";
// A module of its own kind, which cannot become a part of this bundle.
const script: Promise<any> = import(pathToFileURL(path.resolve("scripts/fetch-diagram-app.mjs")).href);

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function tarball(files: Record<string, string>, type = "0"): Buffer {
  const blocks = Object.entries(files).flatMap(([name, text]) => {
    const data = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write(data.length.toString(8).padStart(11, "0"), 124);
    header.write(type, 156);
    return [header, data, Buffer.alloc((512 - (data.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

function appFiles(manifest: object = {}): Record<string, string> {
  const files: Record<string, string> = { "app/index.html": "<html></html>", "engine/engine.cjs": "exports.a = 1;" };
  const list = Object.entries(files).map(([name, text]) => ({ path: name, sha256: sha256(text) }));
  return { ...files, "manifest.json": JSON.stringify({ name: PACKAGE, version: "1.2.0", edition: "ide", hostApi: 1, engineApi: 1, files: list, ...manifest }) };
}

async function withRegistry(tar: Buffer, integrity: string | undefined, run: (registry: string) => Promise<void>): Promise<void> {
  const server = http.createServer((req, res) => {
    if (req.url!.endsWith(".tgz")) return res.end(tar);
    const checksum = integrity ?? `sha512-${createHash("sha512").update(tar).digest("base64")}`;
    res.end(JSON.stringify({ "dist-tags": { latest: "1.2.0" }, versions: { "1.2.0": { dist: { integrity: checksum } } } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as { port: number }).port}/`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

const oldCopy = () => {
  const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-app-")), "diagram-app");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "old"), "");
  return target;
};

test("the newest release replaces the old copy", async () => {
  const { fetchDiagramApp } = await script;
  const target = oldCopy();
  await withRegistry(tarball(appFiles()), undefined, async (registry) => {
    assert.equal((await fetchDiagramApp({ target, registry })).version, "1.2.0");
  });
  assert.deepEqual(fs.readdirSync(target).sort(), ["app", "engine", "manifest.json"]);
});

test("a wrong package is refused and the old copy stays", async () => {
  const { fetchDiagramApp } = await script;
  const target = oldCopy();
  const refused = (files: Record<string, string>, reason: RegExp, options: { integrity?: string; version?: string } = {}) =>
    withRegistry(tarball(files), options.integrity, (registry) => assert.rejects(fetchDiagramApp({ target, registry, version: options.version }), reason));
  await refused(appFiles(), /wrong checksum/, { integrity: "sha512-AAAA" });
  await refused({ ...appFiles(), "app/index.html": "changed" }, /"app\/index\.html" has a wrong checksum/);
  await refused({ ...appFiles(), "app/extra.js": "x" }, /not listed/);
  await refused(appFiles({ hostApi: 2 }), /hostApi 2/);
  await refused(appFiles({ engineApi: 2 }), /engineApi 2/);
  await refused(appFiles({ edition: "web" }), /edition "web"/);
  await refused(appFiles({ version: "1.1.0" }), /says that it is 1\.1\.0/);
  await refused(appFiles(), /does not exist/, { version: "9.9.9" });
  await refused(appFiles(), /not a released version/, { version: "1.2.0-SNAPSHOT" });
  await assert.rejects(fetchDiagramApp({ target, registry: "http://127.0.0.1:9" }), /cannot be reached/);
  await assert.rejects(fetchDiagramApp({ target, registry: undefined }), /DIAGRAM_APP_REGISTRY is not set/);
  assert.deepEqual(fs.readdirSync(target), ["old"]);
});

test("files outside of the package and links are refused", async () => {
  const { readTarball } = await script;
  assert.throws(() => readTarball(tarball({ "../../evil": "x" })), /unsafe path/);
  assert.throws(() => readTarball(tarball({ link: "" }, "2")), /no plain file/);
});
