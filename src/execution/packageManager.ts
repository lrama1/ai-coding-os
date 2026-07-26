/**
 * Package-manager detection — which tool owns this JavaScript workspace.
 *
 * Lockfiles are the usual authority, but a freshly generated project has no
 * lockfile yet — and that gap is exactly where the wrong answer does the
 * most damage. A pnpm workspace installed with npm gets root dependencies
 * only: npm does not read pnpm-workspace.yaml, so every member package is
 * left without node_modules, the build fails with "'vite' is not recognized",
 * and no compiler diagnostic ever appears. Detection therefore looks at the
 * workspace's own declarations (pnpm-workspace.yaml, the packageManager
 * field, workspace:* ranges) with the same weight as lockfiles, and walks
 * upward because a member package inherits the root's choice.
 *
 * No `vscode` import — unit tested directly.
 */

export type PackageManager = "pnpm" | "yarn" | "npm";

/** The filesystem slice detection needs; injectable for tests. */
export interface PmProbeIo {
  exists(path: string): boolean;
  readFile(path: string): string | undefined;
}

function joinPath(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

function parentOf(dir: string): string {
  const normalized = dir.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return normalized; // root ("/", "d:")
  const parent = normalized.slice(0, idx);
  return /^[a-zA-Z]:$/.test(parent) ? `${parent}/` : parent;
}

/**
 * Detect the package manager for a directory, walking up to 4 levels so a
 * workspace member inherits the root's choice. Priority per level:
 * lockfiles (authoritative when present) → pnpm-workspace.yaml →
 * `packageManager` field → `workspace:*` ranges (npm cannot install those
 * at all — EUNSUPPORTEDPROTOCOL).
 */
export function detectPackageManager(cwd: string, io: PmProbeIo): PackageManager {
  let dir = cwd.replace(/\\/g, "/");
  for (let depth = 0; depth < 4; depth++) {
    if (io.exists(joinPath(dir, "pnpm-lock.yaml"))) return "pnpm";
    if (io.exists(joinPath(dir, "yarn.lock"))) return "yarn";
    if (io.exists(joinPath(dir, "package-lock.json"))) return "npm";
    if (io.exists(joinPath(dir, "pnpm-workspace.yaml"))) return "pnpm";

    const raw = io.readFile(joinPath(dir, "package.json"));
    if (raw) {
      try {
        const pkg = JSON.parse(raw);
        const pm = typeof pkg.packageManager === "string" ? pkg.packageManager : "";
        if (pm.startsWith("pnpm")) return "pnpm";
        if (pm.startsWith("yarn")) return "yarn";
        if (pm.startsWith("npm")) return "npm";
        const deps: Record<string, unknown> = { ...pkg.dependencies, ...pkg.devDependencies };
        if (Object.values(deps).some((v) => typeof v === "string" && v.startsWith("workspace:"))) {
          // workspace:* is pnpm/yarn-only; with no yarn.lock anywhere in
          // sight, pnpm is the overwhelmingly likely intent.
          return "pnpm";
        }
      } catch {
        // Unreadable manifest — keep walking.
      }
    }

    const parent = parentOf(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "npm";
}

/**
 * Uppercase a Windows drive letter.
 *
 * `vscode.Uri.fsPath` lowercases the drive ("d:\proj"), and pnpm matches
 * workspace projects by case-sensitive path comparison — a build spawned
 * with a lowercase-drive cwd logs `No projects matched the filters "d:\…"`.
 */
export function normalizeDriveLetter(p: string): string {
  return /^[a-z]:/.test(p) ? p[0].toUpperCase() + p.slice(1) : p;
}
