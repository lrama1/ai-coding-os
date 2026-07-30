import * as fs from "fs";
import * as path from "path";
import {
  DiagnosticRule,
  LanguageAdapter,
  ParsedDiagnosticFields,
  RunTestOptions,
  RuntimeCommandContext,
  StackCommand,
  StackFs,
  TestExecutionResult,
  StackTrace,
  TestCase,
} from "./types";

/**
 * DotnetAdapter — builds and tests .NET projects (C#, F#, VB) with the
 * `dotnet` CLI.
 *
 * Why .NET is a good fit for the execution loop:
 *  - ONE CLI for everything (`dotnet restore/build/test`), so there is no
 *    build-tool fork to detect the way Maven-vs-Gradle would demand.
 *  - `dotnet build` is a real compile gate that fails loudly and cheaply.
 *  - The compiler emits a single, unambiguous diagnostic format:
 *      Program.cs(12,34): error CS0246: The type or namespace ...
 *  - `dotnet test --logger trx` writes structured XML, so test results are
 *    parsed rather than guessed at from console text.
 *
 * Tier: "executed". There is no in-memory Roslyn compile available to this
 * extension (that would need the real SDK and a resolved package graph), so
 * generated C# gets build/test/smoke verification and the healing loops, but
 * NOT the pre-approval shadow typecheck that TypeScript enjoys. Nor is there
 * a C# AST parser, so symbol/call-graph queries fall back to grep +
 * semantic search — the same deal Python, Go and Rust already have.
 */
export class DotnetAdapter implements LanguageAdapter {
  readonly language = "dotnet";
  readonly tier = "executed" as const;
  /**
   * Solution and project files. `.sln` first so a multi-project repo root is
   * recognised as one root rather than N independent ones.
   */
  readonly projectMarkers = ["*.sln", "*.csproj", "*.fsproj", "*.vbproj"] as const;
  readonly indexableExtensions = [".cs", ".fs", ".vb", ".csproj", ".fsproj", ".vbproj", ".sln", ".razor", ".cshtml"] as const;
  /**
   * `bin` and `obj` appear under every single project directory and hold
   * copies of the sources' compiled output — indexing them would double
   * every symbol and bury real code in build artefacts.
   */
  readonly excludedDirNames = ["bin", "obj", "packages", ".vs"] as const;

  async detectEnvironment(cwd: string): Promise<number> {
    const entries = safeReadDir(cwd);
    // A test project is the strongest signal that `dotnet test` will work.
    if (entries.some((e) => /\.(cs|fs|vb)proj$/i.test(e) && /tests?/i.test(e))) return 1.0;
    if (entries.some((e) => /\.sln$/i.test(e))) return 1.0;
    if (entries.some((e) => /\.(cs|fs|vb)proj$/i.test(e))) return 0.95;
    // A directory of C# files with the project file one level up (or absent).
    if (entries.some((e) => /\.(cs|fs|vb)$/i.test(e))) return 0.3;
    return 0;
  }

  /**
   * `dotnet test` restores and builds on the way in, so an explicit restore
   * is only worth adding when the user allows installs — it makes the
   * "packages were never restored" failure surface as its own step instead
   * of hiding inside a build error.
   */
  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] } {
    const args = ["test"];
    const target = this.findBuildTarget(opts.cwd);
    if (target) args.push(target);
    // TRX is the only structured format the bundled loggers produce.
    args.push("--logger", `trx;LogFileName=${TRX_FILE_NAME}`);
    // Console detail is the fallback parser's only input when TRX is absent.
    args.push("--verbosity", "normal");
    // `--filter` accepts both a fully-qualified name and a substring form.
    if (opts.testFilter) args.push("--filter", opts.testFilter);
    // There is no file-level selector; a file maps to its class name.
    else if (opts.testFile) {
      const className = path.basename(opts.testFile).replace(/\.(cs|fs|vb)$/i, "");
      args.push("--filter", `FullyQualifiedName~${className}`);
    }
    if (opts.timeoutMs) args.push("--blame-hang-timeout", `${Math.ceil(opts.timeoutMs / 1000)}s`);
    return { command: "dotnet", args };
  }

  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    // Prefer the TRX file: it names every test and carries full failure text.
    const trx = this.tryParseTrx(stdout, stderr, exitCode, durationMs);
    if (trx) return trx;
    return this.parseConsoleOutput(stdout, stderr, exitCode, durationMs);
  }

  /**
   * Restore (when allowed) then build. `--nologo` keeps the banner out of the
   * diagnostics stream; `-warnaserror:false` makes sure a warning-heavy
   * generated project does not fail the gate on style alone.
   */
  buildRuntimeCommands(ctx: RuntimeCommandContext): StackCommand[] {
    const target = this.findBuildTarget(ctx.cwd);
    const commands: StackCommand[] = [];
    if (ctx.installDependencies) {
      commands.push({ command: "dotnet", args: ["restore", ...(target ? [target] : [])] });
    }
    commands.push({
      command: "dotnet",
      args: [
        "build",
        ...(target ? [target] : []),
        "--nologo",
        // Restore already ran above (or the user declined it); repeating it
        // per-build doubles the slowest step.
        "--no-restore",
        "-warnaserror:false",
      ],
    });
    return commands;
  }

  installCommand(cwd: string): StackCommand {
    const target = this.findBuildTarget(cwd);
    return { command: "dotnet", args: ["restore", ...(target ? [target] : [])] };
  }

  /**
   * True when a test project is present. A bare class library with no test
   * project must report "skipped", not a failure that starts the healing
   * loop — the same reason the TypeScript adapter refuses a manifest-only
   * workspace root.
   */
  hasRunnableTests(cwd: string, sfs: StackFs): boolean {
    const entries = safeReadDir(cwd);
    if (entries.some((e) => /\.(cs|fs|vb)proj$/i.test(e) && /tests?/i.test(e))) return true;
    // A project file that references a test SDK or a known framework.
    for (const entry of entries.filter((e) => /\.(cs|fs|vb)proj$/i.test(e))) {
      const content = sfs.readFile(path.join(cwd, entry));
      if (content && TEST_PACKAGE_PATTERN.test(content)) return true;
    }
    // A solution delegates to its projects; `dotnet test <sln>` runs them all.
    return entries.some((e) => /\.sln$/i.test(e)) && this.solutionMentionsTests(cwd, sfs);
  }

  diagnosticRules(): DiagnosticRule[] {
    return [
      {
        source: "csc",
        // Below tsc (10) but above Go (30): the MSBuild shape is specific
        // (parenthesised position AND a CS/FS/MSB/NETSDK code), so it cannot
        // steal another stack's line, and matching it early avoids the
        // broader "file:line: message" rules getting there first.
        priority: 15,
        // Roslyn wraps nothing — a long message stays on one line. Joining
        // indented follow-ons here would swallow MSBuild's own indented
        // project-context lines.
        match: (line): ParsedDiagnosticFields | undefined => {
          const m = line.match(MSBUILD_DIAGNOSTIC);
          if (!m) return undefined;
          const [, filePath, lineNo, colNo, severity, code, rest] = m;
          return {
            filePath: filePath.trim(),
            line: Number(lineNo),
            column: Number(colNo),
            severity: severity.toLowerCase() === "warning" ? "warning" : "error",
            // MSBuild appends " [/path/to/Project.csproj]" to every line;
            // it is the same project for every diagnostic and only wastes
            // prompt budget.
            message: rest.replace(/\s*\[[^\]]*\.(?:cs|fs|vb)proj\]\s*$/i, "").trim(),
            code,
          };
        },
      },
      {
        source: "msbuild",
        // Project-level failures with no file position (missing SDK, bad
        // target framework). Lower priority — only reached when nothing
        // file-specific matched.
        priority: 70,
        match: (line): ParsedDiagnosticFields | undefined => {
          const m = line.match(MSBUILD_PROJECT_ERROR);
          if (!m) return undefined;
          const [, filePath, severity, code, rest] = m;
          return {
            filePath: filePath.trim(),
            // No position available: point at the file's start rather than
            // inventing a line the repair pass would then "fix".
            line: 1,
            column: 1,
            severity: severity.toLowerCase() === "warning" ? "warning" : "error",
            message: rest.trim(),
            code,
          };
        },
      },
    ];
  }

  missingDependencyPatterns(): RegExp[] {
    return [
      // NuGet restore could not find the package at all.
      /unable to find package ([\w.\-]+)/i,
      // The package is referenced but was never restored.
      /package ([\w.\-]+) is not found on source/i,
      // A using directive for an assembly that is not referenced. CS0246
      // also fires for genuinely undefined local types, so this pattern
      // deliberately requires the namespace form (a dot) — see
      // normalizeDependencyName.
      /the type or namespace name ['"]?([\w.]+\.[\w.]+)['"]? could not be found/i,
    ];
  }

  /**
   * Reduce a .NET specifier to something installable.
   *
   * The default reduction (first path segment) is wrong here: NuGet package
   * ids are dotted (`Microsoft.EntityFrameworkCore`) and must stay whole,
   * whereas the shared rule would cut them at the first dot the way Python
   * submodules are cut.
   */
  normalizeDependencyName(specifier: string): string | undefined {
    if (!specifier.includes(".")) return undefined;
    // A single-segment local type is not a package; only namespace-shaped
    // specifiers are reported as missing dependencies.
    return specifier;
  }

  /**
   * What to hand `dotnet build`/`test`: prefer a solution (it carries every
   * project), else the single project file. Returning undefined lets the CLI
   * apply its own directory search, which is correct when there is exactly
   * one candidate and ambiguous when there are several — hence the explicit
   * pick.
   */
  private findBuildTarget(cwd: string): string | undefined {
    const entries = safeReadDir(cwd);
    const solution = entries.find((e) => /\.sln$/i.test(e));
    if (solution) return solution;
    const projects = entries.filter((e) => /\.(cs|fs|vb)proj$/i.test(e));
    // More than one project and no solution: let the CLI report the
    // ambiguity rather than silently building an arbitrary one.
    if (projects.length === 1) return projects[0];
    return undefined;
  }

  /** Whether any project named in the solution file looks like a test project. */
  private solutionMentionsTests(cwd: string, sfs: StackFs): boolean {
    for (const entry of safeReadDir(cwd).filter((e) => /\.sln$/i.test(e))) {
      const content = sfs.readFile(path.join(cwd, entry));
      if (content && /tests?[\\/][^"]*\.(cs|fs|vb)proj/i.test(content)) return true;
    }
    return false;
  }

  /**
   * Parse the TRX file `--logger trx` produced.
   *
   * TRX is XML, and this parses it with regexes rather than an XML library
   * on purpose: adding a dependency for one file format is not worth it, and
   * the shapes needed here (UnitTestResult attributes, Message/StackTrace
   * elements) are flat and well-specified. `ResultSummary/Counters` is the
   * authoritative tally — reading it means a suite whose individual results
   * fail to parse still reports the right numbers.
   */
  private tryParseTrx(
    stdout: string,
    stderr: string,
    exitCode: number,
    durationMs: number
  ): TestExecutionResult | undefined {
    const trxPath = this.locateTrx(stdout);
    if (!trxPath) return undefined;
    let xml: string;
    try {
      xml = fs.readFileSync(trxPath, "utf8");
    } catch {
      return undefined;
    }

    const testCases: TestCase[] = [];
    const stackTraces: StackTrace[] = [];
    for (const match of xml.matchAll(TRX_RESULT)) {
      const attrs = match[1];
      const body = match[2] ?? "";
      const name = attrValue(attrs, "testName");
      if (!name) continue;
      const outcome = (attrValue(attrs, "outcome") ?? "").toLowerCase();
      const status: TestCase["status"] =
        outcome === "passed" ? "passed"
          : outcome === "failed" ? "failed"
            // NotExecuted covers both [Skip] and tests skipped because a
            // sibling failed to initialise.
            : outcome === "notexecuted" || outcome === "skipped" ? "skipped"
              : "error";
      const message = decodeXml(firstTag(body, "Message") ?? "");
      const stack = decodeXml(firstTag(body, "StackTrace") ?? "");
      testCases.push({
        name,
        suite: attrValue(attrs, "testListId") ? undefined : undefined,
        status,
        durationMs: parseTrxDuration(attrValue(attrs, "duration")),
        errorMessage: message || undefined,
        stackTrace: stack || undefined,
      });
      if (status === "failed" || status === "error") {
        stackTraces.push(this.parseStackTrace(`${message}\n${stack}`.trim(), name));
      }
    }

    const counters = xml.match(TRX_COUNTERS)?.[1];
    const tally = counters
      ? {
        passed: Number(attrValue(counters, "passed") ?? 0),
        failed: Number(attrValue(counters, "failed") ?? 0),
        // "notExecuted" is TRX's word for skipped.
        skipped: Number(attrValue(counters, "notExecuted") ?? 0),
      }
      : undefined;

    const passed = tally?.passed ?? testCases.filter((t) => t.status === "passed").length;
    const failed = tally?.failed ?? testCases.filter((t) => t.status === "failed" || t.status === "error").length;
    const skipped = tally?.skipped ?? testCases.filter((t) => t.status === "skipped").length;

    return {
      // A non-zero exit with zero failures means the test COMMAND broke
      // (build error, missing SDK) rather than a test failing. Reporting
      // that as "failed" would send the healing loop hunting for a test to
      // fix that does not exist.
      status: failed > 0 ? "failed" : exitCode === 0 ? "passed" : "error",
      passedTests: passed,
      failedTests: failed,
      skippedTests: skipped,
      stdout,
      stderr,
      exitCode,
      testCases,
      stackTraces,
      errorType: stackTraces[0]?.errorType,
      summary: `${passed} passed, ${failed} failed, ${skipped} skipped`,
      durationMs,
    };
  }

  /**
   * Fallback for when no TRX was written (an older SDK, or the build failed
   * before any test ran). VSTest prints a summary line:
   *
   *   Passed!  - Failed:     0, Passed:     3, Skipped:     0, Total:     3
   *
   * The tally is authoritative when present. Without it, the exit code
   * decides — and a zero-test run with a non-zero exit is "error", never
   * "failed", so the verifier does not start healing a phantom test.
   */
  private parseConsoleOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    durationMs: number
  ): TestExecutionResult {
    const combined = `${stdout}\n${stderr}`;
    const tally = this.parseVsTestSummary(combined);
    const stackTraces: StackTrace[] = [];
    const testCases: TestCase[] = [];

    // Failed tests are listed as "  Failed TestName [12 ms]" followed by an
    // indented error block.
    for (const match of combined.matchAll(VSTEST_FAILED_TEST)) {
      const name = match[1].trim();
      const start = match.index ?? 0;
      const block = combined.slice(start, start + 1200);
      testCases.push({ name, status: "failed", errorMessage: firstLine(block) });
      stackTraces.push(this.parseStackTrace(block, name));
    }

    const passed = tally?.passed ?? 0;
    const failed = tally?.failed ?? testCases.length;
    return {
      status: failed > 0 ? "failed" : exitCode === 0 ? "passed" : "error",
      passedTests: passed,
      failedTests: failed,
      skippedTests: tally?.skipped ?? 0,
      stdout,
      stderr,
      exitCode,
      testCases: testCases.length > 0 ? testCases : undefined,
      stackTraces,
      errorType: stackTraces[0]?.errorType,
      summary: tally
        ? `${passed} passed, ${failed} failed, ${tally.skipped} skipped`
        : exitCode === 0
          ? "dotnet test reported success but printed no summary"
          : "dotnet test failed before reporting a summary (build or SDK problem)",
      durationMs,
    };
  }

  /** Read VSTest's "Failed: N, Passed: N, Skipped: N" tally. */
  private parseVsTestSummary(text: string): { passed: number; failed: number; skipped: number } | undefined {
    const read = (label: string): number | undefined => {
      const m = text.match(new RegExp(String.raw`\b${label}:\s*(\d+)`, "i"));
      return m ? Number(m[1]) : undefined;
    };
    const passed = read("Passed");
    const failed = read("Failed");
    if (passed === undefined || failed === undefined) return undefined;
    return { passed, failed, skipped: read("Skipped") ?? 0 };
  }

  /**
   * Where `--logger trx` wrote its file. The path is echoed as
   * "Results File: D:\...\TestResults\<name>.trx"; trusting that beats
   * guessing at the TestResults directory layout, which differs between a
   * single project and a solution.
   */
  private locateTrx(stdout: string): string | undefined {
    const m = stdout.match(/Results File:\s*(.+\.trx)\s*$/im);
    if (!m) return undefined;
    const candidate = m[1].trim();
    return fs.existsSync(candidate) ? candidate : undefined;
  }

  /** Normalize a .NET exception + stack into the shared StackTrace shape. */
  private parseStackTrace(raw: string, testName?: string): StackTrace {
    const typeMatch = raw.match(/\b([A-Z][A-Za-z0-9_.]*(?:Exception|Error))\b/);
    const errorType = typeMatch?.[1] ?? "TestFailure";
    const message = firstLine(raw) || (testName ? `${testName} failed` : "Test failed");
    const frames: StackTrace["frames"] = [];
    // "   at Namespace.Class.Method() in D:\proj\File.cs:line 42"
    for (const frame of raw.matchAll(/\bat\s+([^\n(]+?)\s*\([^)]*\)\s*in\s+(.+?):line\s+(\d+)/g)) {
      frames.push({ function: frame[1].trim(), file: frame[2].trim(), line: Number(frame[3]) });
    }
    return { message, errorType, frames, raw: raw.slice(0, 1000) };
  }
}

/**
 * MSBuild/Roslyn diagnostic with a position:
 *   Program.cs(12,34): error CS0246: The type or namespace name 'Foo' ...
 *   /app/Program.cs(5,9): warning CS0168: The variable 'x' is declared ...
 * The code prefix is constrained (CS/FS/BC/MSB/NETSDK/NU) so this cannot
 * claim another stack's "file(1,2): error X" shaped output.
 */
const MSBUILD_DIAGNOSTIC =
  /^(.+?)\((\d+),(\d+)\)\s*:\s*(error|warning)\s+((?:CS|FS|BC|MSB|NETSDK|NU|AD)\d+)\s*:\s*(.*)$/;

/**
 * Project-level failure with no position:
 *   /app/App.csproj : error NU1101: Unable to find package Foo
 */
const MSBUILD_PROJECT_ERROR =
  /^(.+?\.(?:cs|fs|vb)proj)\s*:\s*(error|warning)\s+((?:MSB|NETSDK|NU|CS)\d+)\s*:\s*(.*)$/;

/** Packages that mean "this project runs tests". */
const TEST_PACKAGE_PATTERN =
  /(Microsoft\.NET\.Test\.Sdk|xunit|NUnit|MSTest|IsTestProject)/i;

/** Fixed name so the "Results File:" echo is easy to match and overwrite. */
const TRX_FILE_NAME = "ai-coding-os.trx";

/** One <UnitTestResult .../> or <UnitTestResult ...>…</UnitTestResult>. */
const TRX_RESULT = /<UnitTestResult\b([^>]*?)(?:\/>|>([\s\S]*?)<\/UnitTestResult>)/g;
const TRX_COUNTERS = /<Counters\b([^>]*)\/?>/;

/** "  Failed SomeTest [3 ms]" from VSTest console output. */
const VSTEST_FAILED_TEST = /^\s*(?:X|Failed)\s+(.+?)\s*(?:\[[\d.]+\s*\w+\])?\s*$/gm;

function safeReadDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** Value of an XML attribute within an already-isolated attribute string. */
function attrValue(attrs: string, name: string): string | undefined {
  const m = attrs.match(new RegExp(String.raw`\b${name}\s*=\s*"([^"]*)"`, "i"));
  return m?.[1];
}

/** Text content of the first <tag>…</tag> in a fragment. */
function firstTag(xml: string, tag: string): string | undefined {
  const m = xml.match(new RegExp(String.raw`<${tag}\b[^>]*>([\s\S]*?)<\/${tag}>`, "i"));
  return m?.[1];
}

/** TRX durations are "HH:MM:SS.fffffff". */
function parseTrxDuration(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const m = raw.match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
  if (!m) return undefined;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
}

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    // Ampersand last, or "&amp;lt;" would decode twice.
    .replace(/&amp;/g, "&")
    .trim();
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
}
