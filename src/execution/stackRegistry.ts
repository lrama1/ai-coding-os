/**
 * Stack registry — the ONE place a supported language is registered.
 *
 * Everything stack-specific (test runner, build commands, compiler
 * diagnostics, dependency-missing patterns, project markers, indexable
 * extensions) is declared by the adapter and read from here. Adding a stack
 * is a new adapter file plus one line in `BUILT_IN_ADAPTERS`.
 *
 * This module deliberately has NO `vscode` import so the registry (and every
 * query over it) stays unit-testable.
 */

import { DiagnosticRule, LanguageAdapter, StackFs } from "./types";
import { TypeScriptAdapter } from "./typeScriptAdapter";
import { PythonAdapter } from "./pythonAdapter";
import { GoAdapter } from "./goAdapter";
import { RustAdapter } from "./rustAdapter";
import { DotnetAdapter } from "./dotnetAdapter";
import { JavaAdapter } from "./javaAdapter";

/**
 * Built-in adapters, in detection-priority order. When two adapters return
 * the same confidence for a directory, the earlier one wins.
 */
export const BUILT_IN_ADAPTERS: readonly LanguageAdapter[] = [
  new TypeScriptAdapter(),
  new PythonAdapter(),
  new GoAdapter(),
  new RustAdapter(),
  new DotnetAdapter(),
  new JavaAdapter(),
];

/** Extensions and directories worth indexing regardless of stack. */
const COMMON_INDEXABLE_EXTENSIONS = [".md", ".yaml", ".yml", ".toml", ".ini", ".env", ".json"] as const;

/**
 * A registry over a set of adapters. The module-level `stacks` singleton
 * covers the built-ins; tests build their own instance with fake adapters.
 */
export class StackRegistry {
  private readonly adapters: LanguageAdapter[];

  constructor(adapters: readonly LanguageAdapter[] = BUILT_IN_ADAPTERS) {
    this.adapters = [...adapters];
  }

  /** Register an additional adapter (last, so built-ins keep priority). */
  register(adapter: LanguageAdapter): void {
    this.adapters.push(adapter);
  }

  list(): readonly LanguageAdapter[] {
    return this.adapters;
  }

  languages(): string[] {
    return this.adapters.map((a) => a.language);
  }

  get(language: string): LanguageAdapter | undefined {
    return this.adapters.find((a) => a.language === language);
  }

  /** The support tier for a language; unknown languages are unsupported. */
  tierOf(language: string): "verified" | "executed" | undefined {
    const adapter = this.get(language);
    if (!adapter) return undefined;
    return adapter.tier ?? "executed";
  }

  /**
   * Highest-confidence adapter for a directory. Ties go to the earlier
   * adapter, which is why registration order is priority order.
   */
  async detect(cwd: string): Promise<{ adapter: LanguageAdapter; score: number } | undefined> {
    let best: { adapter: LanguageAdapter; score: number } | undefined;
    for (const adapter of this.adapters) {
      let score = 0;
      try {
        score = await adapter.detectEnvironment(cwd);
      } catch {
        // A broken detector must not take down detection for every stack.
        score = 0;
      }
      if (score > 0 && (!best || score > best.score)) best = { adapter, score };
    }
    return best;
  }

  /**
   * Every file name that marks a project root, across all stacks.
   *
   * An entry may be a bare name (`package.json`) or an extension glob
   * (`*.csproj`) — .NET names its project file after the project, so there is
   * no fixed name to look for.
   */
  projectMarkers(): string[] {
    return unique(this.adapters.flatMap((a) => [...(a.projectMarkers ?? [])]));
  }

  /** The marker globs only, as bare extensions (".csproj"). */
  projectMarkerExtensions(): string[] {
    return unique(
      this.projectMarkers()
        .filter((m) => m.startsWith("*."))
        .map((m) => m.slice(1).toLowerCase())
    );
  }

  /** The marker names that are literal file names. */
  projectMarkerNames(): string[] {
    return this.projectMarkers().filter((m) => !m.includes("*"));
  }

  /**
   * True when `dir` looks like the root of a project of any known stack.
   *
   * `listDir` is optional so existing callers keep working; without it a
   * glob marker cannot be checked and only literal names are tested.
   */
  hasProjectMarker(
    dir: string,
    fs: StackFs,
    join: (a: string, b: string) => string,
    listDir?: (dir: string) => string[]
  ): boolean {
    if (this.projectMarkerNames().some((marker) => fs.exists(join(dir, marker)))) return true;
    const globs = this.projectMarkerExtensions();
    if (globs.length === 0 || !listDir) return false;
    const entries = listDir(dir);
    return entries.some((entry) => {
      const lower = entry.toLowerCase();
      return globs.some((ext) => lower.endsWith(ext));
    });
  }

  /** Extensions worth indexing, across all stacks plus common config/docs. */
  indexableExtensions(): string[] {
    return unique([
      ...this.adapters.flatMap((a) => [...(a.indexableExtensions ?? [])]),
      ...COMMON_INDEXABLE_EXTENSIONS,
    ]);
  }

  /** Directory names no stack wants walked. */
  excludedDirNames(): string[] {
    return unique(this.adapters.flatMap((a) => [...(a.excludedDirNames ?? [])]));
  }

  /**
   * All diagnostic rules, ordered by priority (lower first).
   *
   * Rules are pooled rather than applied per-adapter because a monorepo
   * build interleaves languages in ONE output stream — the parser cannot
   * know which adapter "owns" a given line before matching it.
   */
  diagnosticRules(): DiagnosticRule[] {
    const rules = this.adapters.flatMap((a) => {
      try {
        return a.diagnosticRules?.() ?? [];
      } catch {
        return [];
      }
    });
    return rules.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  }

  /** All "package is not installed" patterns, paired with their adapter. */
  missingDependencyPatterns(): Array<{ adapter: LanguageAdapter; pattern: RegExp }> {
    const out: Array<{ adapter: LanguageAdapter; pattern: RegExp }> = [];
    for (const adapter of this.adapters) {
      for (const pattern of adapter.missingDependencyPatterns?.() ?? []) {
        out.push({ adapter, pattern });
      }
    }
    return out;
  }
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** The registry used in production. */
export const stacks = new StackRegistry();
