// Gets the diagram application (@sharadtech/st-tech-arc) into vendor/diagram-app, which esbuild.js copies into dist/.
//
//   npm run fetch:diagram                                       the newest release
//   DIAGRAM_APP_VERSION=1.2.0 npm run fetch:diagram             this release
//   DIAGRAM_APP_DIR=../st-tech-arc-poc/package npm run fetch:diagram    a build on this machine
//
// Everything is checked before the old copy is replaced: the checksum of the registry, the checksum of every file, the
// edition, and the numbers of the interfaces that the extension was written for.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const PACKAGE = "@sharadtech/st-tech-arc";
export const HOST_API = 1;
export const ENGINE_API = 1;
const TIMEOUT_MS = 60_000;

const fail = (message) => {
  throw new Error(message);
};

/** A path of a package that stays in its folder, or an error. */
function safeName(name) {
  const parts = name.split("/");
  if (!name || name.includes("\\") || name.includes("\0") || path.isAbsolute(name) || parts.some((part) => !part || part === "." || part === "..")) {
    fail(`The package holds a file with the unsafe path "${name}".`);
  }
  return name;
}

/** The files of an npm tarball, whose paths begin with "package/". Anything but plain files and folders is refused. */
export function readTarball(tarball) {
  const tar = gunzipSync(tarball, { maxOutputLength: 100 * 1024 * 1024 });
  const files = new Map();
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.toString("utf8", start, start + length).replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const name = (prefix ? `${prefix}/` : "") + field(0, 100);
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    if (!Number.isInteger(size) || size < 0 || at + 512 + size > tar.length) fail("The package is damaged.");
    // "g" and "x" hold extra details such as times. An "x" could rename the next file: no name here is long enough for it.
    if (type === "x" && /(^|\n)\d+ path=/.test(tar.toString("utf8", at + 512, at + 512 + size))) fail("The package holds a path that is too long.");
    if (type === "" || type === "0") {
      if (!name.startsWith("package/")) fail(`The package holds a file with the unexpected path "${name}".`);
      files.set(safeName(name.slice("package/".length)), Buffer.from(tar.subarray(at + 512, at + 512 + size)));
    } else if (!["5", "g", "x"].includes(type)) {
      fail(`The package holds "${name}", which is no plain file.`);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

function readFolder(folder) {
  const files = new Map();
  for (const entry of fs.readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    files.set(path.relative(folder, file).split(path.sep).join("/"), fs.readFileSync(file));
  }
  return files;
}

/** Checks the files against their manifest and returns it. */
export function checkFiles(files) {
  let manifest;
  try {
    manifest = JSON.parse(files.get("manifest.json").toString("utf8"));
  } catch {
    fail("The package has no manifest.json that can be read.");
  }
  if (manifest.name !== PACKAGE) fail(`This is "${manifest.name}", not ${PACKAGE}.`);
  if (manifest.edition !== "ide") fail(`This is the edition "${manifest.edition}". The extension needs the edition "ide".`);
  for (const [key, wanted] of [["hostApi", HOST_API], ["engineApi", ENGINE_API]]) {
    if (manifest[key] !== wanted) fail(`${PACKAGE} ${manifest.version} has ${key} ${manifest[key]}, and this extension works with ${wanted}. Take another version, or adapt the extension.`);
  }
  if (!Array.isArray(manifest.files)) fail("manifest.json lists no files.");
  const listed = new Set(["manifest.json", "package.json"]);
  for (const { path: name, sha256 } of manifest.files) {
    const data = files.get(safeName(String(name)));
    if (!data) fail(`"${name}" is missing.`);
    if (createHash("sha256").update(data).digest("hex") !== sha256) fail(`"${name}" has a wrong checksum.`);
    listed.add(name);
  }
  for (const name of files.keys()) if (!listed.has(name)) fail(`"${name}" is not listed in manifest.json.`);
  for (const name of ["app/index.html", "engine/engine.cjs"]) if (!listed.has(name)) fail(`"${name}" is missing.`);
  return manifest;
}

async function get(url) {
  let response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    return fail(`${url} cannot be reached: ${error?.cause?.code ?? error?.message ?? error}`);
  }
  if (!response.ok) fail(`${url} answered ${response.status}.`);
  return response;
}

async function download(registry, wanted) {
  const base = registry.replace(/\/+$/, "");
  const about = await (await get(`${base}/${PACKAGE.replace("/", "%2f")}`)).json();
  const version = wanted === "latest" ? about["dist-tags"]?.latest : wanted;
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) fail(`"${version ?? wanted}" is not a released version.`);
  const release = about.versions?.[version];
  if (!release) fail(`${PACKAGE} ${version} does not exist in ${base}.`);
  const expected = String(release.dist?.integrity ?? "").match(/^sha512-([A-Za-z0-9+/=]+)$/)?.[1];
  if (!expected) fail(`${PACKAGE} ${version} has no sha512 checksum.`);
  const tarball = Buffer.from(await (await get(`${base}/${PACKAGE}/-/${PACKAGE.split("/")[1]}-${version}.tgz`)).arrayBuffer());
  if (createHash("sha512").update(tarball).digest("base64") !== expected) fail(`${PACKAGE} ${version} has a wrong checksum.`);
  const files = readTarball(tarball);
  const manifest = checkFiles(files);
  if (manifest.version !== version) fail(`The package says that it is ${manifest.version}, not ${version}.`);
  return { files, manifest };
}

/** Replaces `target` only when everything is right, and returns the manifest. */
export async function fetchDiagramApp({ target, version = "latest", folder, registry }) {
  let files, manifest;
  if (folder) {
    if (!fs.existsSync(path.join(folder, "manifest.json"))) fail(`${folder} holds no built diagram application. Run "npm run package" there first.`);
    files = readFolder(folder);
    manifest = checkFiles(files);
  } else {
    if (!registry) throw new Error("DIAGRAM_APP_REGISTRY is not set: the address of the npm registry that has the diagram application. For a local build set DIAGRAM_APP_DIR instead.");
    ({ files, manifest } = await download(registry, version));
  }
  const fresh = `${target}.new-${process.pid}`;
  fs.rmSync(fresh, { recursive: true, force: true });
  for (const [name, data] of files) {
    if (name === "package.json") continue;
    const file = path.join(fresh, ...name.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data);
  }
  fs.rmSync(target, { recursive: true, force: true });
  fs.renameSync(fresh, target);
  return manifest;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { DIAGRAM_APP_DIR, DIAGRAM_APP_VERSION, DIAGRAM_APP_REGISTRY } = process.env;
  try {
    const { version, gitCommit } = await fetchDiagramApp({
      target: path.join(root, "vendor", "diagram-app"),
      folder: DIAGRAM_APP_DIR?.trim() ? path.resolve(DIAGRAM_APP_DIR.trim()) : undefined,
      version: DIAGRAM_APP_VERSION?.trim() || "latest",
      registry: DIAGRAM_APP_REGISTRY?.trim() || undefined,
    });
    console.log(`Diagram application ${version} (${String(gitCommit).slice(0, 7)}) is in vendor/diagram-app.`);
  } catch (error) {
    console.error(`The diagram application was not replaced. ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
