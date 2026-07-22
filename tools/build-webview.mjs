// esbuild bundler for the React webview.
// Usage: node tools/build-webview.mjs [--watch]
import * as esbuild from "esbuild";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const entry = path.join(root, "src", "ui", "webview", "main.tsx");
const outdir = path.join(root, "out", "webview");

const watch = process.argv.includes("--watch");

/** @type {import("esbuild").BuildOptions} */
const options = {
  entryPoints: [entry],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "es2022",
  jsx: "automatic",
  outfile: path.join(outdir, "bundle.js"),
  sourcemap: true,
  logLevel: "info",
  define: {
    "process.env.NODE_ENV": '"production"',
  },
  loader: { ".ts": "ts", ".tsx": "tsx", ".css": "css" },
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  console.log("[webview] watching…");
} else {
  await esbuild.build(options);
  console.log("[webview] built bundle.js");
}
