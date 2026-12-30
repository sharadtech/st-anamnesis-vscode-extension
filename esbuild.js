const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

function copyWasmAssets() {
  const outDir = path.join(__dirname, "dist", "wasm");
  fs.mkdirSync(outDir, { recursive: true });

  const webTreeSitterWasm = path.join(
    __dirname,
    "node_modules",
    "web-tree-sitter",
    "tree-sitter.wasm"
  );
  if (fs.existsSync(webTreeSitterWasm)) {
    fs.copyFileSync(webTreeSitterWasm, path.join(outDir, "tree-sitter.wasm"));
  }

  const wasmsDir = path.join(__dirname, "node_modules", "tree-sitter-wasms", "out");
  const grammarFiles = [
    "tree-sitter-java.wasm",
    "tree-sitter-javascript.wasm",
    "tree-sitter-typescript.wasm",
    "tree-sitter-tsx.wasm",
    "tree-sitter-html.wasm",
  ];
  for (const file of grammarFiles) {
    const src = path.join(wasmsDir, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(outDir, file));
    }
  }
  console.log("[esbuild] copied tree-sitter WASM assets to dist/wasm/");
}

/** The diagram application (scripts/fetch-diagram-app.mjs) and what draws its pictures. */
function copyDiagramApp() {
  const from = path.join(__dirname, "vendor", "diagram-app");
  if (!fs.existsSync(path.join(from, "manifest.json"))) {
    throw new Error(
      'vendor/diagram-app is missing. Run "npm run fetch:diagram" first (or DIAGRAM_APP_DIR=<folder of a local build> npm run fetch:diagram).'
    );
  }
  const to = path.join(__dirname, "dist", "diagram-app");
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
  fs.copyFileSync(
    path.join(__dirname, "node_modules", "@resvg", "resvg-wasm", "index_bg.wasm"),
    path.join(__dirname, "dist", "wasm", "resvg.wasm")
  );
  const { version } = JSON.parse(fs.readFileSync(path.join(from, "manifest.json"), "utf8"));
  console.log(`[esbuild] copied diagram application ${version} to dist/diagram-app/`);
}

/** @type {import('esbuild').BuildOptions} */
const extensionOptions = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "es2022",
  sourcemap: !production,
  minify: production,
  logLevel: "info",
  // web-tree-sitter's Node binding calls createRequire(import.meta.url).
  // In a CJS bundle import.meta.url is undefined, which throws
  // "The argument 'filename' must be a file URL ... Received undefined".
  // Point it at the bundled file so createRequire works.
  define: {
    "import.meta.url": "__anamnesisImportMetaUrl",
  },
  banner: {
    js: "const __anamnesisImportMetaUrl = require('url').pathToFileURL(__filename).href;",
  },
};

async function main() {
  if (watch) {
    const ctx = await esbuild.context(extensionOptions);
    await ctx.watch();
    copyWasmAssets();
    copyDiagramApp();
    console.log("[esbuild] watching src/extension.ts");
  } else {
    await esbuild.build(extensionOptions);
    copyWasmAssets();
    copyDiagramApp();
    console.log("[esbuild] built dist/extension.js");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
