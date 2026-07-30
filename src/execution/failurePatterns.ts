/**
 * Failure-pattern memory — what broke before, and what fixed it.
 *
 * Every hard-won healing outcome used to evaporate at the end of the run:
 * the same "pnpm workspace installed with npm" mistake cost the same three
 * repair rounds the next day. This store persists (pattern → remedy) pairs
 * across sessions and feeds the relevant ones back into scaffold planning
 * and repair prompts, so the system stops re-learning its own history.
 *
 * Design constraints:
 *  - Patterns are SIGNATURES (a stable key derived from the failure class),
 *    not raw error text — raw text carries paths and line numbers that never
 *    recur. Matching is by signature or by trigger keywords in fresh output.
 *  - The store is small and curated: seeded with the known classes, capped,
 *    and each entry counts its hits so the useful ones surface first.
 *  - No `vscode` import; persistence is injected. Unit tested directly.
 */

export interface FailurePattern {
  /** Stable identity, e.g. "pm-mismatch-pnpm-npm". */
  id: string;
  /** Case-insensitive substrings/regex sources that identify the failure in output. */
  triggers: string[];
  /** What the failure is, phrased for a prompt. */
  problem: string;
  /** What reliably fixes or prevents it, phrased as an instruction. */
  remedy: string;
  /** Where the advice is useful. */
  appliesTo: Array<"scaffold" | "buildRepair" | "testRepair">;
  /** How often this pattern matched — recency-weighted usefulness signal. */
  hits: number;
  /** True for the built-in seeds (never evicted). */
  seeded?: boolean;
  updatedAt: number;
}

export interface FailurePatternStorage {
  read(): string | undefined;
  write(content: string): void;
}

const MAX_LEARNED = 40;
const MAX_PROMPT_ENTRIES = 6;
const MAX_PROMPT_CHARS = 2200;

/**
 * The classes this project has already paid to learn (see repo memory /
 * CLAUDE.md). Seeding them means a fresh install benefits immediately and
 * the learned entries only need to cover genuinely new territory.
 */
export function seedPatterns(): FailurePattern[] {
  const now = Date.now();
  const seed = (p: Omit<FailurePattern, "hits" | "updatedAt" | "seeded">): FailurePattern => ({
    ...p,
    hits: 0,
    seeded: true,
    updatedAt: now,
  });
  return [
    seed({
      id: "pm-mismatch-pnpm-npm",
      triggers: ["is not recognized", "command not found", "pnpm-workspace"],
      problem: "A pnpm workspace was installed with npm, so member packages have no node_modules and tools like vite are 'not recognized'.",
      remedy: "Detect the package manager from pnpm-workspace.yaml / the packageManager field / workspace:* ranges — not just lockfiles — and run install with THAT manager at the workspace root before any build.",
      appliesTo: ["buildRepair"],
    }),
    seed({
      id: "workspace-protocol-npm",
      triggers: ["EUNSUPPORTEDPROTOCOL", "workspace:"],
      problem: "package.json uses workspace:* version ranges but the project is installed with npm, which does not support the workspace: protocol.",
      remedy: "When generating for npm, use \"*\" or a version range for internal packages. workspace:* is only valid under pnpm or Yarn.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "missing-install-after-manifest-change",
      triggers: ["Cannot find module", "ERR_MODULE_NOT_FOUND", "ModuleNotFoundError"],
      problem: "A dependency was added to the manifest but install never re-ran, so every build fails with 'Cannot find module' for a correctly-declared package.",
      remedy: "If an import targets a package that IS declared in the manifest, the fix is to re-run install — do not rewrite correct imports or swap libraries.",
      appliesTo: ["buildRepair", "testRepair"],
    }),
    seed({
      id: "types-package-missing",
      triggers: ["could not find a declaration file for module", "TS7016"],
      problem: "A JS-only dependency is used from TypeScript without its @types package, failing the build with TS7016.",
      remedy: "Add the matching @types/<name> package to devDependencies instead of weakening tsconfig or sprinkling // @ts-ignore.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "vite-env-dts",
      triggers: ["import.meta.env", "TS2339"],
      problem: "Vite projects referencing import.meta.env fail typecheck without a vite-env.d.ts reference file.",
      remedy: "Generate src/vite-env.d.ts containing /// <reference types=\"vite/client\" /> in every Vite package.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "port-in-use",
      triggers: ["EADDRINUSE", "address already in use"],
      problem: "The dev server port is already taken, so startup fails for environmental reasons, not code.",
      remedy: "Read the port from process.env.PORT with a fallback, and treat EADDRINUSE as an environment problem — do not edit application code for it.",
      appliesTo: ["scaffold", "testRepair"],
    }),
    seed({
      id: "esm-cjs-mismatch",
      triggers: ["ERR_REQUIRE_ESM", "Cannot use import statement outside a module", "exports is not defined"],
      problem: "The module systems disagree: package.json \"type\" does not match how files import/require, or a dependency is ESM-only.",
      remedy: "Align package.json \"type\" with the emitted module format (tsconfig module setting) project-wide; prefer \"type\": \"module\" + ESM imports for new projects.",
      appliesTo: ["scaffold", "buildRepair", "testRepair"],
    }),
    // ── .NET ──
    seed({
      id: "dotnet-sdk-version-missing",
      triggers: ["NETSDK1045", "does not support targeting", "current .NET SDK does not support"],
      problem: "The project targets a .NET version newer than the installed SDK, so nothing compiles regardless of the code.",
      remedy: "This is an ENVIRONMENT problem, not a code fault — do not rewrite code for it. Either lower <TargetFramework> to a version the installed SDK supports (check `dotnet --list-sdks`) or report that the user must install the newer SDK.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "dotnet-restore-missing",
      triggers: ["NU1101", "Unable to find package", "are you missing a using directive or an assembly reference"],
      problem: "A NuGet package is referenced in code but is either not in the project file or was never restored, so every type from it fails to resolve.",
      remedy: "Add the PackageReference to the .csproj and run `dotnet restore` — do not delete the using directive or reimplement the library's types. If the PackageReference already exists, the fix is restore alone.",
      appliesTo: ["buildRepair", "testRepair"],
    }),
    seed({
      id: "dotnet-implicit-usings-nullable",
      triggers: ["CS8618", "CS8600", "CS8602", "non-nullable property must contain a non-null value"],
      problem: "New .NET templates enable <Nullable>enable</Nullable>, so uninitialised reference-typed properties are compile errors in generated model classes.",
      remedy: "Fix the declaration, not the setting: give string properties `= string.Empty;`, make genuinely optional ones `string?`, or use `required`. Do not disable <Nullable> to silence this.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "dotnet-multiple-projects",
      triggers: ["MSB1011", "found more than one project", "Specify which project or solution file to use"],
      problem: "A `dotnet build`/`run` ran in a directory holding several projects, so the CLI refused to guess which one.",
      remedy: "Always pass an explicit target: `dotnet run --project <path>.csproj`, or build the .sln. This is a command problem — the code is fine.",
      appliesTo: ["buildRepair"],
    }),
    seed({
      id: "dotnet-dev-cert-https",
      triggers: ["dev-certs", "The SSL connection could not be established", "certificate is not trusted"],
      problem: "Kestrel bound an https endpoint with an untrusted development certificate, so a startup probe fails for certificate reasons rather than code reasons.",
      remedy: "Bind http for local verification (`--urls http://127.0.0.1:<port>`) instead of editing application code; trusting the dev certificate is a one-time user action (`dotnet dev-certs https --trust`).",
      appliesTo: ["scaffold", "testRepair"],
    }),
    // ── Java / Spring Boot ──
    seed({
      id: "java-release-version-unsupported",
      triggers: ["invalid target release", "release version", "invalid source release", "class file has wrong version"],
      problem: "The build targets a Java release newer than the installed JDK, so nothing compiles regardless of the code.",
      remedy: "This is an ENVIRONMENT problem — do not rewrite code for it. Either lower the target release (maven.compiler.release / java.toolchain) to a version the installed JDK supports (check `java -version`) or report that the user must install the newer JDK.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "spring-bean-not-found",
      triggers: ["NoSuchBeanDefinitionException", "required a bean of type", "UnsatisfiedDependencyException", "Consider defining a bean"],
      problem: "Spring could not inject a dependency: the class is not a component, is outside the scanned package tree, or no configuration provides it. This COMPILES cleanly and only fails at startup.",
      remedy: "Annotate the implementation (@Service/@Repository/@Component) AND make sure it lives under the @SpringBootApplication class's package or a package it scans. Do not add @ComponentScan with a wider base package as the first fix — place the class correctly instead.",
      appliesTo: ["scaffold", "testRepair"],
    }),
    seed({
      id: "spring-datasource-missing",
      triggers: ["Failed to configure a DataSource", "url attribute is not specified", "HikariPool", "Cannot determine embedded database driver"],
      problem: "A JPA/JDBC starter is on the classpath but no datasource is configured, so the context fails to start even though the code is correct.",
      remedy: "Add an embedded database dependency (H2 with runtime scope) and set spring.datasource.url in application.properties, or exclude the JPA starter if persistence is not needed. Generated projects should default to H2 so the app boots without external services.",
      appliesTo: ["scaffold", "testRepair"],
    }),
    seed({
      id: "lombok-annotation-processing",
      triggers: ["cannot find symbol", "lombok", "symbol:   method builder()", "symbol:   method getId()"],
      problem: "Lombok-generated methods (getters, builders) are missing at compile time because annotation processing is not configured, producing dozens of 'cannot find symbol' errors that look like missing code.",
      remedy: "Configure Lombok's annotation processor (annotationProcessor in Gradle, or the annotationProcessorPaths of maven-compiler-plugin) — do NOT hand-write the getters Lombok is supposed to generate. Simpler still for generated projects: skip Lombok and write explicit accessors.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "manifest-references-missing-file",
      triggers: [
        "Readme file does not exist",
        "metadata-generation-failed",
        "prepare_metadata_for_build_editable",
        "long_description",
      ],
      problem:
        "A packaging manifest names a file that was never generated (most often pyproject.toml's readme pointing at a README.md that only exists at the repo root), so the build backend fails during metadata generation and `pip install` dies before any code runs.",
      remedy:
        "Every file a manifest references must exist RELATIVE TO THAT MANIFEST — a root README.md does not satisfy backend/pyproject.toml. Generate the referenced file (preferred: a package README is useful anyway) or remove the field. Do not point the field at ../README.md; build backends reject paths outside the project directory.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
    seed({
      id: "maven-dependency-unresolved",
      triggers: ["Could not resolve dependencies", "Could not find artifact", "package does not exist"],
      problem: "An import has no matching dependency in the build file, or the declared coordinate/version does not exist in the repository.",
      remedy: "Add the correct groupId:artifactId to pom.xml/build.gradle rather than deleting the import or reimplementing the library. For Spring Boot, let the parent POM or dependency-management plugin supply the version instead of pinning one that may not exist.",
      appliesTo: ["scaffold", "buildRepair"],
    }),
  ];
}

export class FailurePatternStore {
  private patterns: FailurePattern[] = [];

  constructor(private storage?: FailurePatternStorage) {
    this.load();
  }

  private load(): void {
    let learned: FailurePattern[] = [];
    try {
      const raw = this.storage?.read();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          learned = parsed.filter(
            (p: any): p is FailurePattern =>
              p && typeof p.id === "string" && Array.isArray(p.triggers) && typeof p.remedy === "string"
          );
        }
      }
    } catch {
      // Corrupt store — start from seeds rather than fail the extension.
    }
    // Seeds are canonical: a persisted copy of a seed keeps only its hit count.
    const seeds = seedPatterns();
    const byId = new Map(seeds.map((s) => [s.id, s]));
    for (const p of learned) {
      const seedEntry = byId.get(p.id);
      if (seedEntry) {
        seedEntry.hits = Math.max(seedEntry.hits, p.hits ?? 0);
        seedEntry.updatedAt = p.updatedAt ?? seedEntry.updatedAt;
      } else {
        byId.set(p.id, { ...p, seeded: false });
      }
    }
    this.patterns = [...byId.values()];
  }

  private persist(): void {
    try {
      this.storage?.write(JSON.stringify(this.patterns, null, 2));
    } catch {
      // Storage failures must never break a run.
    }
  }

  list(): FailurePattern[] {
    return [...this.patterns];
  }

  /**
   * Match failure output against known patterns. Bumps hit counts (that is
   * what makes the store learn which advice earns its prompt budget).
   */
  match(output: string, appliesTo?: FailurePattern["appliesTo"][number]): FailurePattern[] {
    const haystack = output.slice(0, 200_000).toLowerCase();
    const matched = this.patterns.filter((p) => {
      if (appliesTo && !p.appliesTo.includes(appliesTo)) return false;
      return p.triggers.some((t) => haystack.includes(t.toLowerCase()));
    });
    if (matched.length > 0) {
      const now = Date.now();
      for (const p of matched) {
        p.hits += 1;
        p.updatedAt = now;
      }
      this.persist();
    }
    return matched;
  }

  /**
   * Record a healing outcome as a reusable pattern.
   *
   * Only called when a fix actually WORKED — a failed repair teaches
   * nothing worth persisting. The signature keys deduplication so the same
   * lesson learned twice strengthens one entry instead of creating two.
   */
  recordLesson(lesson: {
    id: string;
    triggers: string[];
    problem: string;
    remedy: string;
    appliesTo: FailurePattern["appliesTo"];
  }): void {
    if (!lesson.id || lesson.triggers.length === 0 || !lesson.remedy.trim()) return;
    const existing = this.patterns.find((p) => p.id === lesson.id);
    const now = Date.now();
    if (existing) {
      existing.hits += 1;
      existing.updatedAt = now;
      // The freshest phrasing wins; the model may have refined the remedy.
      if (!existing.seeded) {
        existing.remedy = lesson.remedy;
        existing.problem = lesson.problem;
        for (const t of lesson.triggers) {
          if (!existing.triggers.some((x) => x.toLowerCase() === t.toLowerCase())) existing.triggers.push(t);
        }
      }
    } else {
      this.patterns.push({ ...lesson, hits: 1, seeded: false, updatedAt: now });
      this.evictIfNeeded();
    }
    this.persist();
  }

  private evictIfNeeded(): void {
    const learned = this.patterns.filter((p) => !p.seeded);
    if (learned.length <= MAX_LEARNED) return;
    // Drop the least useful learned entry: fewest hits, oldest on ties.
    const loser = learned.sort((a, b) => a.hits - b.hits || a.updatedAt - b.updatedAt)[0];
    this.patterns = this.patterns.filter((p) => p !== loser);
  }

  /**
   * Render the patterns relevant to a phase as a prompt section, most-used
   * first, within a hard character budget. Returns "" when nothing applies —
   * callers append conditionally so a clean run pays zero prompt tokens.
   */
  promptSection(appliesTo: FailurePattern["appliesTo"][number], matchOutput?: string): string {
    let relevant: FailurePattern[];
    if (matchOutput) {
      relevant = this.match(matchOutput, appliesTo);
    } else {
      relevant = this.patterns.filter((p) => p.appliesTo.includes(appliesTo));
    }
    if (relevant.length === 0) return "";
    const ranked = [...relevant].sort((a, b) => b.hits - a.hits || b.updatedAt - a.updatedAt).slice(0, MAX_PROMPT_ENTRIES);
    const lines: string[] = [
      "## Known failure patterns (learned from previous runs of this tool)",
      "",
      "These exact mistakes have happened before. Avoid them, and when an error matches one, apply the known remedy first:",
      "",
    ];
    for (const p of ranked) {
      const entry = `- **${p.problem}** → ${p.remedy}`;
      if (lines.join("\n").length + entry.length > MAX_PROMPT_CHARS) break;
      lines.push(entry);
    }
    return lines.join("\n");
  }
}

/** Build a stable pattern id from an error classification. */
export function signatureFor(errorClass: string): string {
  return errorClass
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}
