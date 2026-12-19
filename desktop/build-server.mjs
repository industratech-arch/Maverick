import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(__dirname, "bundled-server");
const outFile = path.join(outDir, "server.cjs");

const require = createRequire(path.join(rootDir, "package.json"));
const esbuild = require("esbuild");

fs.mkdirSync(outDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(rootDir, "server.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: ["node20"],
  sourcemap: false,
  minify: false,
  external: ["vite", "bufferutil", "utf-8-validate"],
  banner: {
    js: 'const __maverickImportMetaUrl = require("node:url").pathToFileURL(__filename).href;',
  },
  define: {
    "import.meta.url": "__maverickImportMetaUrl",
    "process.env.NODE_ENV": '"production"',
  },
});

const sizeKb = Math.round(fs.statSync(outFile).size / 1024);
console.log(`Bundled standalone desktop server -> ${path.relative(rootDir, outFile)} (${sizeKb} KB)`);
