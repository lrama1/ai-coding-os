/**
 * Shadow typecheck — compile staged files before they ever reach disk.
 *
 * The scaffold pipeline's biggest structural weakness is that the generating
 * model never sees a compiler: files are staged for approval, the first
 * build happens after the whole project exists, and every cross-file type
 * error costs a healBuild round (install + build + a fresh LLM call that has
 * lost the generator's context). This module closes that loop. It typechecks
 * the staged files in a ts-morph in-memory file system — no disk writes, no
 * install, no approval bypass — so errors surface while the scaffold agent
 * still holds the manifest and can repair them for the price of one short
 * completion.
 *
 * The shadow world has no node_modules, so a raw diagnostic list is mostly
 * noise: every `import express from "express"` is an error there. The filter
 * keeps only what is actionable at generation time — cross-file type
 * mismatches and relative imports of files nobody planned — and drops the
 * environment artifacts (bare-specifier module misses, Node globals without
 * @types/node, untyped-module implicit anys).
 *
 * No `vscode` import — unit tested directly.
 */

export interface ShadowFile {
  /** Forward-slash path relative to the project root. */
  path: string;
  content: string;
}

export interface ShadowDiagnostic {
  /** Manifest-relative path of the file the error is in. */
  filePath: string;
  line: number;
  /** TypeScript error code, e.g. 2339. */
  code: number;
  message: string;
}

export interface ShadowCheckResult {
  diagnostics: ShadowDiagnostic[];
  /** Files that were actually part of the compilation. */
  checkedFiles: number;
  /** Total diagnostics before environment noise was filtered out. */
  rawCount: number;
}

/** Node/ambient globals that only exist once @types/node is installed. */
const ENVIRONMENT_GLOBALS = new Set([
  "process",
  "Buffer",
  "__dirname",
  "__filename",
  "require",
  "module",
  "exports",
  "global",
  "globalThis",
  "NodeJS",
  "setImmediate",
  "clearImmediate",
]);

/** Codes that are pure artifacts of compiling without node_modules. */
const ENVIRONMENT_CODES = new Set([
  2688, // Cannot find type definition file
  2580, // Cannot find name 'require'... install @types/node
  2591, // Cannot find name 'process'... install @types/node and add to types
  2582, // Cannot find name 'describe'... install @types/jest or @types/mocha
  2583, // Cannot find name 'Set/Map'... change lib (lib mismatch, not code)
  7016, // Could not find a declaration file for module (implicit any)
  1479, // The current file is a CommonJS module... (module interop noise)
  2354, // This syntax requires an imported helper
]);

/** Pull the quoted module specifier out of a TS2307/TS2792 message. */
function moduleSpecifierFrom(message: string): string | undefined {
  const m = message.match(/Cannot find module '([^']+)'/);
  return m?.[1];
}

/** Resolve a relative import against the importing file's directory. */
function resolveRelative(fromFile: string, specifier: string): string {
  const dir = fromFile.split("/").slice(0, -1);
  const parts = specifier.split("/");
  const out = [...dir];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

/** Extensions a relative import may omit (plus index resolution). */
const RESOLVE_SUFFIXES = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".d.ts", "/index.ts", "/index.tsx"];

/**
 * Does a relative specifier point at something that exists among the staged
 * files? A `.css` or `.svg` import of a real staged file is a bundler
 * concern, not a scaffold mistake — only a miss on a file nobody planned is
 * worth reporting.
 */
function relativeTargetExists(fromFile: string, specifier: string, paths: Set<string>): boolean {
  const base = resolveRelative(fromFile, specifier);
  // A generated `.ts` import written with a `.js` extension (NodeNext style)
  // resolves to the `.ts` file.
  const jsStripped = base.replace(/\.(js|jsx|mjs|cjs)$/, "");
  for (const candidate of [base, jsStripped]) {
    for (const suffix of RESOLVE_SUFFIXES) {
      if (paths.has(candidate + suffix)) return true;
    }
  }
  return false;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function isCheckableSource(path: string): boolean {
  return /\.(ts|tsx)$/.test(path) && !path.endsWith(".d.ts.map");
}

/** Files the compiler should be able to resolve but not report on. */
function isSupportingFile(path: string): boolean {
  return path.endsWith(".json") || path.endsWith(".d.ts");
}

export interface ShadowCheckOptions {
  /** Cap on reported diagnostics (default 60). */
  maxDiagnostics?: number;
  /** Cap on diagnostics per file (default 10). */
  maxPerFile?: number;
}

/**
 * Typecheck staged files without touching the disk.
 *
 * Returns only diagnostics a generation-time repair can act on. An empty
 * result does NOT mean the project will build — dependencies are not
 * installed in the shadow world — it means no cross-file contradiction was
 * detectable, which is the failure class this exists to catch.
 */
export function shadowTypecheck(files: ShadowFile[], opts: ShadowCheckOptions = {}): ShadowCheckResult {
  const maxDiagnostics = Math.max(1, opts.maxDiagnostics ?? 60);
  const maxPerFile = Math.max(1, opts.maxPerFile ?? 10);

  const staged = files.map((f) => ({ path: normalizePath(f.path), content: f.content }));
  const sources = staged.filter((f) => isCheckableSource(f.path));
  if (sources.length === 0) return { diagnostics: [], checkedFiles: 0, rawCount: 0 };

  const allPaths = new Set(staged.map((f) => f.path));

  // Required lazily, mirroring tsAstParser: ts-morph is heavy and this path
  // only runs during scaffold.
  const { Project, ts } = require("ts-morph") as typeof import("ts-morph");
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: {
      // Match what SCAFFOLD_FILE_SYSTEM promises the model ("strict": true)
      // so the shadow check and the real build agree on what an error is.
      strict: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      jsx: ts.JsxEmit.ReactJSX,
      lib: ["lib.es2022.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
      esModuleInterop: true,
      allowSyntheticDefaultImports: true,
      resolveJsonModule: true,
      skipLibCheck: true,
      noEmit: true,
      // The shadow world has no installed types; implicit-any *within* our
      // own files is still caught by `strict`.
      types: [],
    },
  });

  for (const f of staged) {
    if (isCheckableSource(f.path) || isSupportingFile(f.path)) {
      try {
        project.createSourceFile(`/${f.path}`, f.content, { overwrite: true });
      } catch {
        // An unparseable file will be caught by its own syntax diagnostics
        // if it is a source file; supporting files are best-effort.
      }
    }
  }

  const perFile = new Map<string, number>();
  const diagnostics: ShadowDiagnostic[] = [];
  let rawCount = 0;

  for (const diag of project.getPreEmitDiagnostics()) {
    rawCount++;
    const source = diag.getSourceFile();
    if (!source) continue;
    const filePath = normalizePath(source.getFilePath());
    // Only report on files we staged (never lib files).
    if (!allPaths.has(filePath)) continue;

    const code = diag.getCode();
    const message = flattenMessage(diag.getMessageText());

    if (ENVIRONMENT_CODES.has(code)) continue;

    if (code === 2307 || code === 2792) {
      const spec = moduleSpecifierFrom(message);
      if (!spec) continue;
      // Bare specifier — a package that would live in node_modules. The
      // shadow world cannot see it; the real build and healBuild own that.
      if (!spec.startsWith(".") && !spec.startsWith("/")) continue;
      // Relative import of a file that exists among the staged files —
      // an asset or a resolution-style difference, not a missing file.
      if (relativeTargetExists(filePath, spec, allPaths)) continue;
    }

    if (code === 2304) {
      const m = message.match(/Cannot find name '([^']+)'/);
      if (m && ENVIRONMENT_GLOBALS.has(m[1])) continue;
    }

    const count = perFile.get(filePath) ?? 0;
    if (count >= maxPerFile) continue;
    perFile.set(filePath, count + 1);

    const line = diag.getLineNumber() ?? 1;
    diagnostics.push({ filePath, line, code, message });
    if (diagnostics.length >= maxDiagnostics) break;
  }

  return { diagnostics, checkedFiles: sources.length, rawCount };
}

/**
 * Structural type covering ts-morph's DiagnosticMessageChain wrapper class
 * (getter methods, not plain fields — and its module identity differs
 * between "ts-morph" and "@ts-morph/common", so naming the real type makes
 * one of the two fail to assign).
 */
interface MessageChainLike {
  getMessageText(): string;
  getNext(): MessageChainLike[] | undefined;
}

function flattenMessage(text: string | MessageChainLike): string {
  if (typeof text === "string") return text;
  const parts: string[] = [text.getMessageText()];
  for (const next of text.getNext() ?? []) parts.push(flattenMessage(next));
  return parts.join(" ");
}

/** Group diagnostics by file for a prompt or an audit line. */
export function formatShadowDiagnostics(diagnostics: ShadowDiagnostic[]): string {
  const byFile = new Map<string, ShadowDiagnostic[]>();
  for (const d of diagnostics) {
    const list = byFile.get(d.filePath) ?? [];
    list.push(d);
    byFile.set(d.filePath, list);
  }
  const sections: string[] = [];
  for (const [file, list] of byFile) {
    const lines = list.map((d) => `  - line ${d.line} [TS${d.code}]: ${d.message}`);
    sections.push(`${file}:\n${lines.join("\n")}`);
  }
  return sections.join("\n");
}

/** The staged paths that have at least one diagnostic. */
export function filesWithDiagnostics(diagnostics: ShadowDiagnostic[]): string[] {
  return [...new Set(diagnostics.map((d) => d.filePath))];
}
