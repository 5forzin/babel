import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(desktopDir, "..", "..");
const outDir = path.join(desktopDir, "resources");
fs.mkdirSync(outDir, { recursive: true });

await build({
  entryPoints: [path.join(repoRoot, "apps", "daemon", "dist", "index.js")],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile: path.join(outDir, "babel-daemon.mjs"),
  external: ["node:*", "bufferutil", "utf-8-validate"],
  banner: {
    js: 'import { createRequire as __babelCreateRequire } from "node:module"; const require = __babelCreateRequire(import.meta.url);'
  },
  sourcemap: false,
  minify: false
});

console.log("[babel-bundle] Bundled resources/babel-daemon.mjs");
