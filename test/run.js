// Bundles each test/*.test.ts with a `vscode` stub and runs it with node:test
// in a throwaway HOME, so nothing touches the real ~/.anamnesis.
const { buildSync } = require("esbuild");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const root = path.join(__dirname, "..");
const out = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-test-"));
const only = process.argv[2];

// Tests of diagrams run with the real diagram application, laid out as in the installed extension.
const extension = path.join(out, "extension");
const hasDiagramApp = fs.existsSync(path.join(root, "vendor", "diagram-app", "manifest.json"));
if (hasDiagramApp) {
  fs.mkdirSync(path.join(extension, "dist", "wasm"), { recursive: true });
  fs.symlinkSync(path.join(root, "media"), path.join(extension, "media"));
  fs.symlinkSync(path.join(root, "vendor", "diagram-app"), path.join(extension, "dist", "diagram-app"));
  fs.copyFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm"), path.join(extension, "dist", "wasm", "resvg.wasm"));
} else {
  console.warn('vendor/diagram-app is missing, so the tests that need the diagram application are skipped. Run "npm run fetch:diagram" first.');
}
const files = fs.readdirSync(__dirname).filter((f) => f.endsWith(".test.ts") && (!only || f.includes(only)));
let failed = false;
for (const file of files) {
  const outfile = path.join(out, file.replace(/\.ts$/, ".js"));
  buildSync({
    entryPoints: [path.join(__dirname, file)],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node18",
    outfile,
    alias: { vscode: path.join(__dirname, "vscode-stub.js") },
    logLevel: "error",
  });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "anamnesis-home-"));
  const res = spawnSync(process.execPath, ["--test", "--test-reporter=spec", "--test-timeout=30000", ...(process.env.TEST_PATTERN ? ["--test-name-pattern", process.env.TEST_PATTERN] : []), outfile], {
    stdio: "inherit",
    // Own port range, so tests never meet the real IDE gateways (17840+). Another one lets two runs go side by side.
    env: { ...process.env, HOME: home, USERPROFILE: home, ANAMNESIS_GATEWAY_PORT_BASE: process.env.TEST_PORT_BASE || "27840", ANAMNESIS_TEST_EXTENSION: hasDiagramApp ? extension : "" },
    cwd: root,
  });
  if (res.status !== 0) failed = true;
}
process.exit(failed ? 1 : 0);
