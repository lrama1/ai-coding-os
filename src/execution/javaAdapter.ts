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
 * JavaAdapter — builds and tests JVM projects (Java, Kotlin, Groovy) with
 * Maven or Gradle.
 *
 * The one real complication versus .NET is that there is no single CLI: a
 * project is Maven or Gradle, and either may ship a WRAPPER (`mvnw`,
 * `gradlew`) that pins the build-tool version. The wrapper always wins when
 * present — it is the only way to be sure the build runs the version the
 * project was written for, and a generated project frequently targets a
 * newer Maven/Gradle than the machine has installed.
 *
 * Test results come from JUnit XML, which Maven (Surefire) and Gradle both
 * emit in the same schema — so one parser covers both.
 *
 * Tier: "executed". There is no in-memory javac available here (it needs the
 * real JDK and a resolved classpath), so generated Java gets build/test/
 * smoke verification and the healing loops but NOT the pre-approval shadow
 * typecheck TypeScript enjoys, and no call graph.
 */
export class JavaAdapter implements LanguageAdapter {
  readonly language = "java";
  readonly tier = "executed" as const;
  readonly projectMarkers = ["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"] as const;
  readonly indexableExtensions = [".java", ".kt", ".kts", ".groovy", ".gradle", ".properties", ".jsp"] as const;
  /**
   * `target` (Maven) and `build` (Gradle) hold compiled copies of the
   * sources; `.gradle` is a local cache. Indexing them doubles every symbol.
   */
  readonly excludedDirNames = ["target", "build", ".gradle", ".mvn", "out"] as const;

  async detectEnvironment(cwd: string): Promise<number> {
    const entries = safeReadDir(cwd);
    const has = (name: string) => entries.includes(name);
    // A build file is definitive.
    if (has("pom.xml")) return 1.0;
    if (has("build.gradle") || has("build.gradle.kts")) return 1.0;
    // A settings file alone marks a Gradle multi-project root whose build
    // logic lives in the subprojects.
    if (has("settings.gradle") || has("settings.gradle.kts")) return 0.9;
    // Sources with the build file elsewhere (or missing).
    if (fs.existsSync(path.join(cwd, "src", "main", "java"))) return 0.3;
    return 0;
  }

  /**
   * Maven runs tests as part of its lifecycle; Gradle has a `test` task.
   * Both are told to keep going after a failure so one broken module does
   * not hide the rest of the suite from the healing loop.
   */
  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] } {
    const tool = detectBuildTool(opts.cwd, realFs);
    if (tool.kind === "gradle") {
      const args = [...tool.leadingArgs, "test", "--console=plain"];
      // Gradle caches an up-to-date test task and prints nothing, which the
      // parser cannot distinguish from "no tests ran".
      args.push("--rerun-tasks");
      const filter = opts.testFilter ?? classNameOf(opts.testFile);
      if (filter) args.push("--tests", filter.includes("*") ? filter : `*${filter}*`);
      return { command: tool.command, args };
    }
    const args = [...tool.leadingArgs, "test", "--batch-mode", "-Dstyle.color=never"];
    // A test failure must still produce the XML report the parser reads.
    args.push("-Dmaven.test.failure.ignore=true");
    const filter = opts.testFilter ?? classNameOf(opts.testFile);
    if (filter) args.push(`-Dtest=${filter}`);
    return { command: tool.command, args };
  }

  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    // The report directory is derived from the output, so the cwd does not
    // have to be threaded through parseExecutionResult (whose signature is
    // shared by every adapter).
    const reports = this.locateReportFiles(stdout, stderr);
    if (reports.length > 0) {
      const parsed = this.parseJUnitReports(reports, stdout, stderr, exitCode, durationMs);
      if (parsed) return parsed;
    }
    return this.parseConsoleOutput(stdout, stderr, exitCode, durationMs);
  }

  /**
   * Compile without running tests. `-o`/`--offline` is deliberately NOT
   * used: a generated project has never resolved its dependencies, so
   * offline mode would fail on every one of them.
   */
  buildRuntimeCommands(ctx: RuntimeCommandContext): StackCommand[] {
    const tool = detectBuildTool(ctx.cwd, ctx.fs);
    if (tool.kind === "gradle") {
      return [
        {
          command: tool.command,
          // `classes` + `testClasses` compiles main AND test sources without
          // executing anything — the closest Gradle equivalent of a
          // typecheck. `assemble` would also package jars, which is slower
          // and can fail for reasons unrelated to the code compiling.
          args: [...tool.leadingArgs, "classes", "testClasses", "--console=plain"],
        },
      ];
    }
    return [
      {
        command: tool.command,
        // `test-compile` compiles main and test sources and stops before
        // running tests. `-DskipTests` on `package` would still build jars.
        args: [...tool.leadingArgs, "test-compile", "--batch-mode", "-Dstyle.color=never"],
      },
    ];
  }

  /**
   * Dependency resolution as its own step, so "nothing was downloaded" shows
   * up as a distinct failure rather than hiding inside a compile error.
   */
  installCommand(cwd: string, sfs: StackFs): StackCommand {
    const tool = detectBuildTool(cwd, sfs);
    if (tool.kind === "gradle") {
      return { command: tool.command, args: [...tool.leadingArgs, "dependencies", "--console=plain"] };
    }
    return {
      command: tool.command,
      args: [...tool.leadingArgs, "dependency:go-offline", "--batch-mode", "-Dstyle.color=never"],
    };
  }

  /**
   * True when there is a test source tree or a declared test framework.
   *
   * A multi-module root delegates to its modules (`mvn test` at the root
   * runs all of them), so a root with `<modules>` reports true and the
   * shared test-root resolution then runs it once instead of per module.
   */
  hasRunnableTests(cwd: string, sfs: StackFs): boolean {
    if (fs.existsSync(path.join(cwd, "src", "test", "java")) ||
      fs.existsSync(path.join(cwd, "src", "test", "kotlin"))) {
      return true;
    }
    const pom = sfs.readFile(path.join(cwd, "pom.xml"));
    if (pom) {
      if (/<modules>/i.test(pom)) return true;
      if (TEST_DEPENDENCY_PATTERN.test(pom)) return true;
    }
    for (const name of ["build.gradle", "build.gradle.kts"]) {
      const gradle = sfs.readFile(path.join(cwd, name));
      if (gradle && TEST_DEPENDENCY_PATTERN.test(gradle)) return true;
    }
    // A Gradle settings file lists subprojects that carry the tests.
    for (const name of ["settings.gradle", "settings.gradle.kts"]) {
      if (sfs.exists(path.join(cwd, name))) return true;
    }
    return false;
  }

  diagnosticRules(): DiagnosticRule[] {
    return [
      {
        source: "maven",
        // Maven's bracketed position is a distinctive shape; matching it
        // before the plain javac rule keeps the `[ERROR] ` prefix from
        // ending up inside the file path.
        priority: 22,
        match: (line): ParsedDiagnosticFields | undefined => {
          const m = line.match(MAVEN_DIAGNOSTIC);
          if (!m) return undefined;
          const [, severity, filePath, lineNo, colNo, message] = m;
          return {
            filePath: filePath.trim(),
            line: Number(lineNo),
            column: Number(colNo),
            severity: severity.toLowerCase() === "warning" ? "warning" : "error",
            message: message.trim(),
          };
        },
      },
      {
        source: "javac",
        // Requires a .java/.kt file, so it cannot claim Go's or Python's
        // similarly-shaped "file:line: message" output.
        priority: 25,
        match: (line): ParsedDiagnosticFields | undefined => {
          const m = line.match(JAVAC_DIAGNOSTIC);
          if (!m) return undefined;
          const [, filePath, lineNo, severity, message] = m;
          return {
            filePath: stripGradlePrefix(filePath.trim()),
            line: Number(lineNo),
            // javac reports a line and marks the column with a caret on a
            // following line; 1 is honest rather than invented.
            column: 1,
            severity: severity.toLowerCase() === "warning" ? "warning" : "error",
            message: message.trim(),
          };
        },
      },
      {
        source: "kotlinc",
        // Kotlin: "e: file:///app/src/main/kotlin/App.kt:12:5 message"
        priority: 26,
        match: (line): ParsedDiagnosticFields | undefined => {
          const m = line.match(KOTLIN_DIAGNOSTIC);
          if (!m) return undefined;
          const [, severity, filePath, lineNo, colNo, message] = m;
          return {
            filePath: stripGradlePrefix(filePath.trim()),
            line: Number(lineNo),
            column: Number(colNo),
            severity: severity === "w" ? "warning" : "error",
            message: message.trim(),
          };
        },
      },
    ];
  }

  missingDependencyPatterns(): RegExp[] {
    return [
      // javac: the import target is not on the classpath.
      /package ([\w.]+) does not exist/i,
      // Maven resolution failure. The coordinate is group/artifact/version;
      // normalizeDependencyName trims it to group:artifact.
      /could not resolve dependencies[\s\S]{0,120}?([\w.\-]+:[\w.\-]+:[\w.\-]+:[\w.\-]+)/i,
      /could not find artifact ([\w.\-]+:[\w.\-]+:[\w.\-]+:?[\w.\-]*)/i,
      // Gradle.
      /could not (?:find|resolve) ([\w.\-]+:[\w.\-]+:[\w.\-]+)/i,
    ];
  }

  /**
   * Reduce a JVM specifier to something installable.
   *
   * Maven coordinates are `group:artifact:type:version` — the installable
   * identity is `group:artifact`, and keeping the version would make the
   * same missing dependency look different on every version bump. Package
   * names stay whole: the default reduction would cut `org.springframework`
   * at the first dot, which names nothing.
   */
  normalizeDependencyName(specifier: string): string | undefined {
    if (specifier.includes(":")) {
      const parts = specifier.split(":");
      return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : specifier;
    }
    if (specifier.includes(".")) return specifier;
    return undefined;
  }

  /**
   * JUnit XML report files for this run.
   *
   * The build's own output names the module directories it worked in, which
   * is what makes this work for a multi-module project: probing only the cwd
   * would find the aggregator's empty report directory and conclude nothing
   * ran.
   */
  private locateReportFiles(stdout: string, stderr: string): string[] {
    const roots = new Set<string>();
    const text = `${stdout}\n${stderr}`;

    // Surefire announces its directory outright.
    for (const m of text.matchAll(/Surefire report directory:\s*(.+)$/gim)) {
      roots.add(m[1].trim());
    }
    // Otherwise derive module roots from any absolute path the build printed
    // and probe the conventional report locations under each.
    for (const m of text.matchAll(/([A-Za-z]:[\\/][^\s:]+|\/[^\s:]+)[\\/](?:target|build)[\\/]/g)) {
      roots.add(path.join(m[1], "target", "surefire-reports"));
      roots.add(path.join(m[1], "target", "failsafe-reports"));
      roots.add(path.join(m[1], "build", "test-results", "test"));
    }

    const files: string[] = [];
    for (const dir of roots) {
      for (const entry of safeReadDir(dir)) {
        // Surefire writes both TEST-*.xml (JUnit schema) and *.txt summaries;
        // Gradle writes TEST-*.xml only.
        if (/^TEST-.*\.xml$/i.test(entry)) files.push(path.join(dir, entry));
      }
    }
    return files;
  }

  /**
   * Parse JUnit XML, the schema Surefire and Gradle share.
   *
   * Regexes rather than an XML dependency, for the same reason as the .NET
   * TRX parser: the shapes needed here are flat and well-specified. The
   * `<testsuite>` attributes are the authoritative tally, so a suite whose
   * individual cases fail to parse still reports the right numbers.
   */
  private parseJUnitReports(
    files: string[],
    stdout: string,
    stderr: string,
    exitCode: number,
    durationMs: number
  ): TestExecutionResult | undefined {
    const testCases: TestCase[] = [];
    const stackTraces: StackTrace[] = [];
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let sawSuite = false;

    for (const file of files) {
      let xml: string;
      try {
        xml = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const suite of xml.matchAll(JUNIT_SUITE_OPEN)) {
        sawSuite = true;
        const attrs = suite[1];
        const total = Number(attrValue(attrs, "tests") ?? 0);
        const failures = Number(attrValue(attrs, "failures") ?? 0);
        const errors = Number(attrValue(attrs, "errors") ?? 0);
        const skips = Number(attrValue(attrs, "skipped") ?? 0);
        failed += failures + errors;
        skipped += skips;
        // "passed" is not an attribute; it is whatever is left over.
        passed += Math.max(0, total - failures - errors - skips);
      }

      for (const testcase of xml.matchAll(JUNIT_TESTCASE)) {
        const attrs = testcase[1];
        const body = testcase[2] ?? "";
        const name = attrValue(attrs, "name");
        if (!name) continue;
        const suiteName = attrValue(attrs, "classname");
        const isSkipped = /<skipped\b/i.test(body);
        const problem = body.match(JUNIT_PROBLEM);
        const status: TestCase["status"] = problem
          ? problem[1].toLowerCase() === "error" ? "error" : "failed"
          : isSkipped ? "skipped" : "passed";
        const message = decodeXml(attrValue(problem?.[2] ?? "", "message") ?? "");
        const detail = decodeXml(problem?.[3] ?? "");
        testCases.push({
          name,
          suite: suiteName,
          status,
          durationMs: secondsToMs(attrValue(attrs, "time")),
          errorMessage: message || undefined,
          stackTrace: detail || undefined,
        });
        if (status === "failed" || status === "error") {
          const type = decodeXml(attrValue(problem?.[2] ?? "", "type") ?? "");
          stackTraces.push(this.parseStackTrace(`${type}: ${message}\n${detail}`.trim(), name));
        }
      }
    }

    if (!sawSuite && testCases.length === 0) return undefined;

    return {
      // A non-zero exit with no failed test means the BUILD broke, not a
      // test. Calling that "failed" would send the healing loop looking for
      // a test to fix that does not exist.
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
   * Fallback when no XML report exists (compilation failed before any test
   * ran, or the report directory could not be located).
   *
   * Maven prints "Tests run: 8, Failures: 1, Errors: 0, Skipped: 2" — once
   * per module plus once as the summary — so the LAST occurrence is taken.
   * Gradle prints "5 tests completed, 2 failed".
   */
  private parseConsoleOutput(
    stdout: string,
    stderr: string,
    exitCode: number,
    durationMs: number
  ): TestExecutionResult {
    const text = `${stdout}\n${stderr}`;
    const tally = this.parseMavenSummary(text) ?? this.parseGradleSummary(text);
    const stackTraces: StackTrace[] = [];
    const testCases: TestCase[] = [];

    for (const m of text.matchAll(MAVEN_FAILED_TEST)) {
      const name = m[1].trim();
      const start = m.index ?? 0;
      const block = text.slice(start, start + 1200);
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
          ? "the build succeeded but printed no test summary"
          : "the build failed before any test reported (compilation or dependency problem)",
      durationMs,
    };
  }

  private parseMavenSummary(text: string): { passed: number; failed: number; skipped: number } | undefined {
    let last: RegExpMatchArray | undefined;
    for (const m of text.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/g)) {
      last = m;
    }
    if (!last) return undefined;
    const total = Number(last[1]);
    const failures = Number(last[2]);
    const errors = Number(last[3]);
    const skips = Number(last[4]);
    return {
      passed: Math.max(0, total - failures - errors - skips),
      failed: failures + errors,
      skipped: skips,
    };
  }

  private parseGradleSummary(text: string): { passed: number; failed: number; skipped: number } | undefined {
    const m = text.match(/(\d+)\s+tests?\s+completed(?:,\s*(\d+)\s+failed)?(?:,\s*(\d+)\s+skipped)?/i);
    if (!m) return undefined;
    const total = Number(m[1]);
    const failed = Number(m[2] ?? 0);
    const skipped = Number(m[3] ?? 0);
    return { passed: Math.max(0, total - failed - skipped), failed, skipped };
  }

  /** Normalize a JVM exception + stack into the shared StackTrace shape. */
  private parseStackTrace(raw: string, testName?: string): StackTrace {
    const typeMatch = raw.match(/\b((?:[a-z][\w]*\.)*[A-Z][\w$]*(?:Exception|Error|Failure))\b/);
    const errorType = typeMatch?.[1] ?? "TestFailure";
    const message = firstLine(raw) || (testName ? `${testName} failed` : "Test failed");
    const frames: StackTrace["frames"] = [];
    // "at com.example.OrderService.create(OrderService.java:42)"
    for (const frame of raw.matchAll(/\bat\s+([\w.$<>]+)\(([\w$]+\.(?:java|kt)):(\d+)\)/g)) {
      frames.push({ function: frame[1], file: frame[2], line: Number(frame[3]) });
    }
    return { message, errorType, frames, raw: raw.slice(0, 1000) };
  }
}

/** Which build tool owns a directory, and how to invoke it. */
export interface JvmBuildTool {
  kind: "maven" | "gradle";
  /** Executable to run: a wrapper script when present, else the system tool. */
  command: string;
  /** Arguments that must precede the goal/task (none today; kept for clarity). */
  leadingArgs: string[];
  /** True when a project-local wrapper is being used. */
  wrapper: boolean;
}

/**
 * Detect Maven vs Gradle, preferring a project WRAPPER over the system tool.
 *
 * The wrapper matters more here than the equivalent choice does elsewhere: it
 * pins the build-tool version, and a generated project routinely targets a
 * newer Gradle than the machine has (Gradle refuses to build with a version
 * older than the plugins require, with an error that looks nothing like a
 * version problem). Walking up 3 levels finds the wrapper for a module in a
 * multi-module repo, where only the root carries it.
 *
 * Gradle is checked before Maven only when both exist at the same level,
 * which is rare and ambiguous; a `pom.xml` at a nearer level still wins.
 */
export function detectBuildTool(cwd: string, sfs: StackFs): JvmBuildTool {
  const isWindows = process.platform === "win32";
  const mavenWrapper = isWindows ? "mvnw.cmd" : "mvnw";
  const gradleWrapper = isWindows ? "gradlew.bat" : "gradlew";

  let dir = cwd;
  for (let depth = 0; depth < 3; depth++) {
    const hasPom = sfs.exists(path.join(dir, "pom.xml"));
    const hasGradle =
      sfs.exists(path.join(dir, "build.gradle")) ||
      sfs.exists(path.join(dir, "build.gradle.kts")) ||
      sfs.exists(path.join(dir, "settings.gradle")) ||
      sfs.exists(path.join(dir, "settings.gradle.kts"));

    if (hasPom || hasGradle) {
      // Prefer the wrapper of whichever tool this level declares. The
      // wrapper may live at a higher level than the module's build file,
      // hence the separate upward search below.
      if (hasPom && !hasGradle) {
        return mavenTool(findUpward(cwd, mavenWrapper, sfs));
      }
      if (hasGradle && !hasPom) {
        return gradleTool(findUpward(cwd, gradleWrapper, sfs));
      }
      // Both present: the wrapper that exists decides; Maven if neither.
      const gradleWrapperPath = findUpward(cwd, gradleWrapper, sfs);
      if (gradleWrapperPath) return gradleTool(gradleWrapperPath);
      return mavenTool(findUpward(cwd, mavenWrapper, sfs));
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // Nothing declared: Maven is the safer default, since `mvn` with no pom
  // fails immediately and clearly rather than doing something unexpected.
  return mavenTool(findUpward(cwd, mavenWrapper, sfs));
}

function mavenTool(wrapperPath: string | undefined): JvmBuildTool {
  return {
    kind: "maven",
    command: wrapperPath ?? "mvn",
    leadingArgs: [],
    wrapper: !!wrapperPath,
  };
}

function gradleTool(wrapperPath: string | undefined): JvmBuildTool {
  return {
    kind: "gradle",
    command: wrapperPath ?? "gradle",
    leadingArgs: [],
    wrapper: !!wrapperPath,
  };
}

/**
 * Find a wrapper script at or above `cwd`, returned as an absolute path.
 *
 * An absolute path avoids the `./gradlew` versus `gradlew` shell difference
 * (a bare name is not resolved from the current directory on Unix) and works
 * when the command runs from a module subdirectory.
 */
function findUpward(cwd: string, name: string, sfs: StackFs): string | undefined {
  let dir = cwd;
  for (let depth = 0; depth < 4; depth++) {
    const candidate = path.join(dir, name);
    if (sfs.exists(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Maven with a position:
 *   [ERROR] /app/src/main/java/App.java:[12,34] cannot find symbol
 * The `[ERROR]` prefix is optional because Surefire and some plugins omit it.
 */
const MAVEN_DIAGNOSTIC =
  /^(?:\[(ERROR|WARNING)\]\s+)?(.+?\.(?:java|kt)):\[(\d+),(\d+)\]\s*(.*)$/;

/**
 * Plain javac, which Gradle passes through:
 *   /app/src/main/java/App.java:12: error: cannot find symbol
 */
const JAVAC_DIAGNOSTIC = /^(.+?\.(?:java|kt)):(\d+):\s*(error|warning)\s*:\s*(.*)$/;

/**
 * Kotlin compiler:
 *   e: file:///app/src/main/kotlin/App.kt:12:5 Unresolved reference: foo
 */
const KOTLIN_DIAGNOSTIC = /^([ew]):\s+(?:file:\/\/)?(.+?\.kts?):(\d+):(\d+)\s+(.*)$/;

/** Dependencies that mean "this project runs tests". */
const TEST_DEPENDENCY_PATTERN =
  /(spring-boot-starter-test|junit|testng|mockito|kotlin-test|assertj|testImplementation)/i;

/** `<testsuite ...>` — the authoritative per-suite tally. */
const JUNIT_SUITE_OPEN = /<testsuite\b([^>]*)>/g;
/** `<testcase .../>` or `<testcase ...>…</testcase>`. */
const JUNIT_TESTCASE = /<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
/** A failure or error inside a testcase: [, kind, attrs, body]. */
const JUNIT_PROBLEM = /<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/i;

/** "[ERROR] createsOrder  Time elapsed: 0.01 s  <<< FAILURE!" */
const MAVEN_FAILED_TEST = /^\s*(?:\[ERROR\]\s+)?(\S+?)\s+Time elapsed:.*<<<\s*(?:FAILURE|ERROR)!/gm;

const realFs: StackFs = {
  exists: (p) => fs.existsSync(p),
  readFile: (p) => {
    try {
      return fs.readFileSync(p, "utf8");
    } catch {
      return undefined;
    }
  },
};

function safeReadDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** A test file maps to its class name; there is no file-level selector. */
function classNameOf(testFile: string | undefined): string | undefined {
  if (!testFile) return undefined;
  return path.basename(testFile).replace(/\.(java|kt)$/i, "");
}

/** Gradle prints `file://` URIs; the repair pass needs a plain path. */
function stripGradlePrefix(filePath: string): string {
  return filePath.replace(/^file:\/\/+/i, "").replace(/^([A-Za-z]):?\//, "$1:/");
}

function attrValue(attrs: string, name: string): string | undefined {
  const m = attrs.match(new RegExp(String.raw`\b${name}\s*=\s*"([^"]*)"`, "i"));
  return m?.[1];
}

/** JUnit XML durations are seconds with a decimal fraction. */
function secondsToMs(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.round(value * 1000) : undefined;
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
