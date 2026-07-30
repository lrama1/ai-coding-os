/**
 * Manifest file-reference checking — does a packaging manifest point at files
 * that exist?
 *
 * Field report (2026-07-29, spongebob-001): a generated FastAPI backend had
 * `readme = "README.md"` in `backend/pyproject.toml` while the only README
 * lived at the repo root. Hatchling treats a missing readme as a hard error,
 * so `pip install -e .` died with `OSError: Readme file does not exist` —
 * before a single line of the app ran.
 *
 * This class of bug is invisible to every gate we already have:
 *  - `compileall` (the Python build gate) never reads pyproject.toml
 *  - the shadow typecheck is TypeScript-only
 *  - the smoke run never starts, because the install failed first
 *  - the spec check reads code, not packaging metadata
 *
 * So it is checked here, mechanically, at plan-and-generate time. Two rules:
 * a referenced file must be planned, and it must be resolved RELATIVE TO THE
 * MANIFEST (a root README does not satisfy `backend/pyproject.toml`).
 *
 * No `vscode` import — pure, unit tested.
 */

/** The subset of a planned/generated file this module needs. */
export interface ManifestFileRef {
  path: string;
  content?: string;
}

export interface MissingManifestReference {
  /** The manifest that names the missing file, as planned. */
  manifestPath: string;
  /** The manifest field or key that names it, e.g. `readme`. */
  field: string;
  /** The reference exactly as written in the manifest. */
  reference: string;
  /** The path the reference resolves to, relative to the project root. */
  resolvedPath: string;
  /** Ready-to-use prompt/log text. */
  message: string;
}

/** Normalize to forward slashes and drop a leading "./". */
function norm(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function dirOf(p: string): string {
  const n = norm(p);
  const idx = n.lastIndexOf("/");
  return idx < 0 ? "" : n.slice(0, idx);
}

/** Resolve `reference` relative to the directory holding `manifestPath`. */
export function resolveAgainstManifest(manifestPath: string, reference: string): string {
  const ref = norm(reference);
  const dir = dirOf(manifestPath);
  if (!dir) return ref;
  const parts = `${dir}/${ref}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join("/");
}

/**
 * A manifest field that names a file, and how to read it out of the content.
 *
 * Only fields whose absence is a HARD build error are listed. A missing
 * `license-file` is usually tolerated; a missing `readme` is not, and neither
 * is a `package.json` "main" that points nowhere once something imports the
 * package. Being conservative matters: a false positive costs a needless
 * repair call and teaches the model to distrust the check.
 */
interface ManifestRule {
  /** Which manifest file names this rule applies to (lowercased). */
  manifest: string;
  field: string;
  /** Pull every referenced path out of the manifest content. */
  extract(content: string): string[];
  /** Why the build breaks without it, phrased for a repair prompt. */
  consequence: string;
}

/** `readme = "README.md"` or `readme = {file = "README.md", ...}` */
function extractPyprojectReadme(content: string): string[] {
  const out: string[] = [];
  // Inline table form first: readme = { file = "README.md", content-type = ... }
  const table = content.match(/^\s*readme\s*=\s*\{[^}]*?\bfile\s*=\s*["']([^"']+)["']/m);
  if (table) out.push(table[1]);
  else {
    const plain = content.match(/^\s*readme\s*=\s*["']([^"']+)["']/m);
    if (plain) out.push(plain[1]);
  }
  return out;
}

/** `license = { file = "LICENSE" }` — hatchling errors on a missing file too. */
function extractPyprojectLicenseFile(content: string): string[] {
  const m = content.match(/^\s*license\s*=\s*\{[^}]*?\bfile\s*=\s*["']([^"']+)["']/m);
  return m ? [m[1]] : [];
}

/** setuptools/hatch dynamic readme: `file = ["README.md"]` under a readme table. */
function extractPyprojectDynamicReadme(content: string): string[] {
  const section = content.match(/^\s*\[tool\.setuptools\.dynamic\][\s\S]*?(?=^\s*\[|\s*$)/m);
  if (!section) return [];
  const m = section[0].match(/^\s*readme\s*=\s*\{[^}]*?\bfile\s*=\s*\[?\s*["']([^"']+)["']/m);
  return m ? [m[1]] : [];
}

const RULES: readonly ManifestRule[] = [
  {
    manifest: "pyproject.toml",
    field: "readme",
    extract: extractPyprojectReadme,
    consequence:
      "the build backend (hatchling/setuptools) raises \"Readme file does not exist\" and `pip install` fails before any code runs",
  },
  {
    manifest: "pyproject.toml",
    field: "license.file",
    extract: extractPyprojectLicenseFile,
    consequence: "the build backend fails to read the declared license file during metadata generation",
  },
  {
    manifest: "pyproject.toml",
    field: "tool.setuptools.dynamic.readme",
    extract: extractPyprojectDynamicReadme,
    consequence: "setuptools cannot resolve the dynamic readme and metadata generation fails",
  },
  {
    manifest: "setup.cfg",
    field: "long_description",
    extract: (content) => {
      const m = content.match(/^\s*long_description\s*=\s*file:\s*(.+)$/m);
      return m ? m[1].split(",").map((s) => s.trim()).filter(Boolean) : [];
    },
    consequence: "setuptools cannot read the declared long_description file and metadata generation fails",
  },
];

/**
 * Find manifest references that no planned file satisfies.
 *
 * `files` may be planned entries (path only, before generation) or generated
 * ones (path + content). Content is required to inspect a manifest, so a
 * planned-but-unwritten manifest simply contributes nothing — this is a
 * post-generation check by nature.
 */
export function findMissingManifestReferences(
  files: readonly ManifestFileRef[]
): MissingManifestReference[] {
  const existing = new Set(files.map((f) => norm(f.path).toLowerCase()));
  const findings: MissingManifestReference[] = [];

  for (const file of files) {
    if (!file.content) continue;
    const name = norm(file.path).split("/").pop()?.toLowerCase() ?? "";
    for (const rule of RULES) {
      if (name !== rule.manifest) continue;
      let references: string[];
      try {
        references = rule.extract(file.content);
      } catch {
        continue; // a broken extractor must never fail the run
      }
      for (const reference of references) {
        // A URL or an absolute path is not ours to validate.
        if (/^[a-z]+:\/\//i.test(reference) || reference.startsWith("/") || /^[A-Za-z]:[\\/]/.test(reference)) {
          continue;
        }
        const resolvedPath = resolveAgainstManifest(file.path, reference);
        if (existing.has(resolvedPath.toLowerCase())) continue;
        findings.push({
          manifestPath: norm(file.path),
          field: rule.field,
          reference,
          resolvedPath,
          message:
            `${norm(file.path)} declares ${rule.field} = "${reference}", which resolves to ` +
            `${resolvedPath} — no such file was generated, so ${rule.consequence}`,
        });
      }
    }
  }
  return findings;
}

/**
 * The cheapest correct repair: generate the file the manifest promised.
 *
 * Preferred over editing the manifest because the reference is almost always
 * intentional (a package SHOULD have a readme) and because a per-package
 * README is genuinely useful to the user. Only used for references we know
 * how to satisfy with a sensible stub; anything else is reported for the
 * repair pass to handle.
 */
export function autofixableReference(finding: MissingManifestReference): { path: string; content: string } | undefined {
  const name = finding.resolvedPath.split("/").pop()?.toLowerCase() ?? "";
  if (!/^readme(\.md|\.rst|\.txt)?$/.test(name)) return undefined;
  const packageDir = finding.manifestPath.split("/").slice(0, -1).join("/");
  const title = packageDir || "Project";
  return {
    path: finding.resolvedPath,
    content:
      `# ${title}\n\n` +
      `This package is described by \`${finding.manifestPath}\`.\n\n` +
      `See the repository root README for setup and run instructions.\n`,
  };
}
