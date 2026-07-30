import { strict as assert } from "assert";
import * as nodeFs from "fs";
import * as nodePath from "path";
import * as os from "os";
import { JavaAdapter, detectBuildTool } from "../src/execution/javaAdapter";
import { parseBuildDiagnostics, detectEnvironmentProblem } from "../src/execution/buildDiagnostics";
import { missingDependencyName } from "../src/execution/diagnosticsReport";
import { detectSmokeTargets, SmokeFs } from "../src/execution/smokeRun";
import { buildSetupSteps } from "../src/orchestration/nextSteps";
import { StackFs } from "../src/execution/types";

const adapter = new JavaAdapter();
const norm = (p: string) => p.replace(/\\/g, "/");

const memFs = (files: Record<string, string>): StackFs => ({
  exists: (p) => Object.prototype.hasOwnProperty.call(files, norm(p)),
  readFile: (p) => files[norm(p)],
});

/** Wrapper script names differ by platform; tests must not hardcode one. */
const MVNW = process.platform === "win32" ? "mvnw.cmd" : "mvnw";
const GRADLEW = process.platform === "win32" ? "gradlew.bat" : "gradlew";

describe("detectBuildTool", () => {
  it("detects Maven from pom.xml", () => {
    const tool = detectBuildTool("/app", memFs({ "/app/pom.xml": "<project/>" }));
    assert.equal(tool.kind, "maven");
    assert.equal(tool.command, "mvn");
    assert.equal(tool.wrapper, false);
  });

  it("detects Gradle from build.gradle.kts", () => {
    const tool = detectBuildTool("/app", memFs({ "/app/build.gradle.kts": "plugins {}" }));
    assert.equal(tool.kind, "gradle");
    assert.equal(tool.command, "gradle");
  });

  it("prefers the wrapper over the system tool", () => {
    // The wrapper pins the build-tool version; a generated project routinely
    // targets a newer Gradle than the machine has installed.
    const tool = detectBuildTool(
      "/app",
      memFs({ "/app/build.gradle": "plugins {}", [`/app/${GRADLEW}`]: "#!/bin/sh" })
    );
    assert.equal(tool.wrapper, true);
    assert.ok(norm(tool.command).endsWith(GRADLEW));
    // Absolute, so it works from a module subdirectory and needs no "./".
    assert.ok(norm(tool.command).startsWith("/app"));
  });

  it("finds a wrapper that lives above the module", () => {
    // In a multi-module repo only the root carries the wrapper.
    const tool = detectBuildTool(
      "/repo/service",
      memFs({ "/repo/service/pom.xml": "<project/>", [`/repo/${MVNW}`]: "#!/bin/sh" })
    );
    assert.equal(tool.kind, "maven");
    assert.equal(tool.wrapper, true);
  });

  it("walks up to find the build file for a source subdirectory", () => {
    const tool = detectBuildTool("/app/src/main/java", memFs({ "/app/pom.xml": "<project/>" }));
    assert.equal(tool.kind, "maven");
  });

  it("treats a Gradle settings file alone as a Gradle project", () => {
    const tool = detectBuildTool("/app", memFs({ "/app/settings.gradle": "rootProject.name='x'" }));
    assert.equal(tool.kind, "gradle");
  });

  it("defaults to Maven when nothing declares a build tool", () => {
    // `mvn` with no pom fails immediately and clearly, which beats guessing.
    assert.equal(detectBuildTool("/empty", memFs({})).kind, "maven");
  });
});

describe("JavaAdapter — build commands", () => {
  it("compiles main and test sources without running tests (Maven)", () => {
    const cmds = adapter.buildRuntimeCommands({
      cwd: "/app",
      installDependencies: true,
      fs: memFs({ "/app/pom.xml": "<project/>" }),
    });
    assert.equal(cmds.length, 1);
    assert.ok(cmds[0].args.includes("test-compile"));
    // Batch mode keeps the download progress spam out of the diagnostics.
    assert.ok(cmds[0].args.includes("--batch-mode"));
  });

  it("compiles main and test sources without packaging (Gradle)", () => {
    const cmds = adapter.buildRuntimeCommands({
      cwd: "/app",
      installDependencies: true,
      fs: memFs({ "/app/build.gradle": "plugins {}" }),
    });
    assert.deepEqual(cmds[0].args.filter((a) => !a.startsWith("--")), ["classes", "testClasses"]);
    // `assemble` would also build jars — slower and can fail for reasons
    // unrelated to whether the code compiles.
    assert.ok(!cmds[0].args.includes("assemble"));
  });

  it("uses dependency resolution as its install step", () => {
    const maven = adapter.installCommand("/app", memFs({ "/app/pom.xml": "<project/>" }));
    assert.ok(maven.args.includes("dependency:go-offline"));
    const gradle = adapter.installCommand("/app", memFs({ "/app/build.gradle": "" }));
    assert.ok(gradle.args.includes("dependencies"));
  });
});

describe("JavaAdapter — test command", () => {
  it("keeps the XML report on failure (Maven)", () => {
    // Without this the report the parser reads is never written and a real
    // failure degrades to "no tests found".
    const { args } = adapter.buildTestCommand({ cwd: "/app" });
    assert.ok(args.includes("-Dmaven.test.failure.ignore=true"));
  });

  it("forces Gradle to re-run cached tests", () => {
    // An up-to-date Gradle test task prints nothing and writes no report,
    // which the parser cannot distinguish from "no tests ran".
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "aicos-jgradle-"));
    try {
      nodeFs.writeFileSync(nodePath.join(dir, "build.gradle"), "plugins {}", "utf8");
      const { command, args } = adapter.buildTestCommand({ cwd: dir });
      assert.ok(command.endsWith("gradle") || command.endsWith(GRADLEW));
      assert.ok(args.includes("test"));
      assert.ok(args.includes("--rerun-tasks"));
    } finally {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("wraps a Gradle test filter in wildcards so a bare class name matches", () => {
    // Gradle's --tests wants a fully-qualified pattern; a bare class name
    // matches nothing without them.
    const dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "aicos-jgradle2-"));
    try {
      nodeFs.writeFileSync(nodePath.join(dir, "build.gradle"), "plugins {}", "utf8");
      const { args } = adapter.buildTestCommand({ cwd: dir, testFilter: "OrderTest" });
      const i = args.indexOf("--tests");
      assert.ok(i >= 0);
      assert.equal(args[i + 1], "*OrderTest*");
    } finally {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("maps a test FILE to a class-name filter", () => {
    const { args } = adapter.buildTestCommand({ cwd: "/app", testFile: "src/test/java/com/x/OrderTest.java" });
    assert.ok(args.some((a) => a === "-Dtest=OrderTest"));
  });

  it("prefers an explicit filter over the file-derived one", () => {
    const { args } = adapter.buildTestCommand({
      cwd: "/app",
      testFile: "src/test/java/com/x/OrderTest.java",
      testFilter: "PaymentTest",
    });
    assert.ok(args.some((a) => a === "-Dtest=PaymentTest"));
    assert.ok(!args.some((a) => a === "-Dtest=OrderTest"));
  });
});

describe("JavaAdapter — diagnostics", () => {
  it("parses Maven's bracketed position format", () => {
    const out = parseBuildDiagnostics(
      "[ERROR] /app/src/main/java/com/x/App.java:[12,34] cannot find symbol"
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].source, "maven");
    assert.equal(out[0].line, 12);
    assert.equal(out[0].column, 34);
    assert.equal(out[0].message, "cannot find symbol");
    // The [ERROR] prefix must not end up inside the path.
    assert.ok(out[0].filePath.endsWith("App.java"));
  });

  it("parses plain javac output", () => {
    const out = parseBuildDiagnostics("/app/src/main/java/App.java:12: error: cannot find symbol");
    assert.equal(out.length, 1);
    assert.equal(out[0].source, "javac");
    assert.equal(out[0].line, 12);
    // javac marks the column with a caret on a later line; 1 is honest.
    assert.equal(out[0].column, 1);
  });

  it("records javac warnings as warnings", () => {
    const out = parseBuildDiagnostics("/app/src/main/java/App.java:5: warning: [deprecation] foo() is deprecated");
    assert.equal(out[0].severity, "warning");
  });

  it("parses Kotlin compiler output and strips the file:// prefix", () => {
    const out = parseBuildDiagnostics("e: file:///app/src/main/kotlin/App.kt:12:5 Unresolved reference: foo");
    assert.equal(out.length, 1);
    assert.equal(out[0].source, "kotlinc");
    assert.equal(out[0].line, 12);
    assert.equal(out[0].column, 5);
    // A file:// URI is not a path the repair pass can open.
    assert.ok(!out[0].filePath.startsWith("file:"));
  });

  it("treats a Kotlin 'w:' line as a warning", () => {
    const out = parseBuildDiagnostics("w: file:///app/src/main/kotlin/App.kt:3:1 Variable is never used");
    assert.equal(out[0].severity, "warning");
  });

  it("does not swallow other stacks' diagnostics", () => {
    // Every rule must decline output that is not its own: Go's
    // "file:line:col: message" is close to javac's shape, and MSBuild's
    // parenthesised form is identical to tsc's.
    const out = parseBuildDiagnostics(
      [
        "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3'.",
        "Program.cs(12,34): error CS0246: missing type",
        "./cmd/main.go:6:2: undefined: fmt.Printz",
        "/app/src/main/java/App.java:9: error: ';' expected",
        "[ERROR] /app/src/main/java/Other.java:[4,10] incompatible types",
        "api/app.py:9:1: error: Name 'foo' is not defined",
      ].join("\n")
    );
    assert.deepEqual(out.map((d) => d.source), [
      "tsc",
      "csc",
      "go",
      "javac",
      "maven",
      "python",
    ]);
  });

  it("treats a missing JDK as an environment problem", () => {
    // The remedy is installing a JDK, not editing code.
    const env = detectEnvironmentProblem(
      "[ERROR] No compiler is provided in this environment. Perhaps you are running on a JRE rather than a JDK?"
    );
    assert.ok(env);
    assert.equal(env?.kind, "missing-install");
  });

  it("does NOT treat an unresolved coordinate as an environment problem", () => {
    // A wrong groupId:artifactId is a code fault the repair pass can fix;
    // running an install again would change nothing.
    assert.equal(
      detectEnvironmentProblem("[ERROR] Could not resolve dependencies for project com.x:api:jar:0.0.1"),
      undefined
    );
  });
});

describe("JavaAdapter — missing dependencies", () => {
  it("keeps a Java package name whole", () => {
    // The shared reduction would cut this at the first dot, naming nothing.
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "package org.springframework.boot does not exist",
    });
    assert.equal(got, "org.springframework.boot");
  });

  it("reduces a Maven coordinate to group:artifact", () => {
    // Keeping the version would make the same missing dependency look
    // different on every version bump.
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "Could not find artifact org.postgresql:postgresql:jar:42.7.0 in central",
    });
    assert.equal(got, "org.postgresql:postgresql");
  });

  it("handles a Gradle resolution failure", () => {
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "Could not find com.google.guava:guava:33.0.0-jre",
    });
    assert.equal(got, "com.google.guava:guava");
  });
});

describe("JavaAdapter — report parsing", () => {
  let dir: string;
  let reportDir: string;

  beforeEach(() => {
    dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "aicos-java-"));
    reportDir = nodePath.join(dir, "target", "surefire-reports");
    nodeFs.mkdirSync(reportDir, { recursive: true });
  });
  afterEach(() => {
    try {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  /** stdout as Surefire prints it, naming the report directory. */
  const stdoutFor = () => `Surefire report directory: ${reportDir}\n`;

  const writeReport = (name: string, xml: string) => {
    nodeFs.writeFileSync(nodePath.join(reportDir, name), xml, "utf8");
  };

  it("reads the JUnit XML tally and every test name", () => {
    writeReport(
      "TEST-com.x.OrderTest.xml",
      `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="com.x.OrderTest" tests="3" failures="0" errors="0" skipped="1" time="0.412">
  <testcase name="createsOrder" classname="com.x.OrderTest" time="0.012"/>
  <testcase name="rejectsEmptyCart" classname="com.x.OrderTest" time="0.003"/>
  <testcase name="pending" classname="com.x.OrderTest"><skipped/></testcase>
</testsuite>`
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 0, 500);
    assert.equal(r.status, "passed");
    assert.equal(r.passedTests, 2);
    assert.equal(r.skippedTests, 1);
    assert.equal(r.failedTests, 0);
    assert.deepEqual(r.testCases?.map((t) => t.name), ["createsOrder", "rejectsEmptyCart", "pending"]);
    // JUnit times are seconds; the shared shape wants milliseconds.
    assert.equal(r.testCases?.[0].durationMs, 12);
    assert.equal(r.testCases?.[2].status, "skipped");
  });

  it("extracts the failure message and a usable file/line frame", () => {
    writeReport(
      "TEST-com.x.OrderTest.xml",
      `<testsuite name="com.x.OrderTest" tests="1" failures="1" errors="0" skipped="0">
  <testcase name="createsOrder" classname="com.x.OrderTest" time="0.02">
    <failure message="expected: &lt;2&gt; but was: &lt;1&gt;" type="org.opentest4j.AssertionFailedError">
org.opentest4j.AssertionFailedError: expected: &lt;2&gt; but was: &lt;1&gt;
	at com.x.OrderTest.createsOrder(OrderTest.java:42)
    </failure>
  </testcase>
</testsuite>`
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 500);
    assert.equal(r.status, "failed");
    assert.equal(r.failedTests, 1);
    assert.equal(r.testCases?.[0].errorMessage, "expected: <2> but was: <1>");
    // Without a real file and line the repair pass has nothing to work from.
    assert.equal(r.stackTraces[0].frames[0]?.line, 42);
    assert.equal(r.stackTraces[0].frames[0]?.file, "OrderTest.java");
    assert.ok(r.stackTraces[0].errorType.includes("AssertionFailedError"));
  });

  it("counts an <error> as a failure, not a separate outcome", () => {
    writeReport(
      "TEST-com.x.BootTest.xml",
      `<testsuite name="com.x.BootTest" tests="1" failures="0" errors="1" skipped="0">
  <testcase name="contextLoads" classname="com.x.BootTest">
    <error message="Failed to load ApplicationContext" type="java.lang.IllegalStateException">
java.lang.IllegalStateException: Failed to load ApplicationContext
	at com.x.BootTest.contextLoads(BootTest.java:11)
    </error>
  </testcase>
</testsuite>`
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 500);
    assert.equal(r.failedTests, 1);
    assert.equal(r.status, "failed");
    assert.equal(r.testCases?.[0].status, "error");
  });

  it("merges reports from several modules", () => {
    writeReport(
      "TEST-com.x.A.xml",
      `<testsuite name="com.x.A" tests="2" failures="0" errors="0" skipped="0"><testcase name="a1"/><testcase name="a2"/></testsuite>`
    );
    writeReport(
      "TEST-com.x.B.xml",
      `<testsuite name="com.x.B" tests="2" failures="1" errors="0" skipped="0"><testcase name="b1"/><testcase name="b2"><failure message="nope"/></testcase></testsuite>`
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 500);
    assert.equal(r.passedTests, 3);
    assert.equal(r.failedTests, 1);
    assert.equal(r.testCases?.length, 4);
  });

  it("trusts the testsuite attributes over the individual cases", () => {
    // A report whose cases fail to parse must still report real numbers
    // rather than silently claiming nothing ran.
    writeReport(
      "TEST-com.x.C.xml",
      `<testsuite name="com.x.C" tests="9" failures="2" errors="0" skipped="1"></testsuite>`
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 500);
    assert.equal(r.passedTests, 6);
    assert.equal(r.failedTests, 2);
    assert.equal(r.skippedTests, 1);
  });

  it("falls back to the Maven console summary when no report exists", () => {
    const stdout = [
      "[INFO] Running com.x.OrderTest",
      "[ERROR] Tests run: 4, Failures: 1, Errors: 0, Skipped: 1",
      "[ERROR] Tests run: 4, Failures: 1, Errors: 0, Skipped: 1, Time elapsed: 0.5 s",
    ].join("\n");
    const r = adapter.parseExecutionResult(stdout, "", 1, 500);
    assert.equal(r.passedTests, 2);
    assert.equal(r.failedTests, 1);
    assert.equal(r.skippedTests, 1);
    assert.equal(r.status, "failed");
  });

  it("falls back to the Gradle console summary", () => {
    const r = adapter.parseExecutionResult("5 tests completed, 2 failed", "", 1, 500);
    assert.equal(r.failedTests, 2);
    assert.equal(r.passedTests, 3);
  });

  it("classifies a build that died before testing as error, not failed", () => {
    // No test failed, so "failed" would send the healing loop hunting for a
    // test to fix that does not exist.
    const r = adapter.parseExecutionResult("[ERROR] BUILD FAILURE", "", 1, 100);
    assert.equal(r.status, "error");
    assert.equal(r.failedTests, 0);
    assert.ok(/before any test reported/.test(r.summary));
  });
});

describe("JavaAdapter — hasRunnableTests", () => {
  let dir: string;

  beforeEach(() => {
    dir = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "aicos-jtests-"));
  });
  afterEach(() => {
    try {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  const realFs: StackFs = {
    exists: (p) => nodeFs.existsSync(p),
    readFile: (p) => {
      try {
        return nodeFs.readFileSync(p, "utf8");
      } catch {
        return undefined;
      }
    },
  };
  const write = (rel: string, content: string) => {
    const full = nodePath.join(dir, rel);
    nodeFs.mkdirSync(nodePath.dirname(full), { recursive: true });
    nodeFs.writeFileSync(full, content, "utf8");
  };

  it("accepts a project with a test source tree", () => {
    write("src/test/java/com/x/OrderTest.java", "class OrderTest {}");
    write("pom.xml", "<project/>");
    assert.equal(adapter.hasRunnableTests(dir, realFs), true);
  });

  it("accepts a pom that declares a test framework", () => {
    write("pom.xml", "<project><dependencies><dependency><artifactId>spring-boot-starter-test</artifactId></dependency></dependencies></project>");
    assert.equal(adapter.hasRunnableTests(dir, realFs), true);
  });

  it("accepts a multi-module aggregator, which delegates to its modules", () => {
    write("pom.xml", "<project><modules><module>api</module></modules></project>");
    assert.equal(adapter.hasRunnableTests(dir, realFs), true);
  });

  it("rejects a library pom with no tests or test framework", () => {
    // Reporting "no tests" as skipped keeps the healing loop from burning
    // rounds inventing fixes for a suite that does not exist.
    write("pom.xml", "<project><artifactId>core</artifactId></project>");
    assert.equal(adapter.hasRunnableTests(dir, realFs), false);
  });

  it("scores a pom as a definitive detection", async () => {
    write("pom.xml", "<project/>");
    assert.equal(await adapter.detectEnvironment(dir), 1.0);
  });

  it("does not claim a directory with no JVM build files", async () => {
    write("readme.md", "# hi");
    assert.equal(await adapter.detectEnvironment(dir), 0);
  });
});

describe("smoke run — Spring Boot", () => {
  const smokeFs = (files: Record<string, string>, dirs: Record<string, string[]> = {}): SmokeFs => ({
    exists: (p) => Object.prototype.hasOwnProperty.call(files, norm(p)),
    readFile: (p) => files[norm(p)],
    listDirs: (p) => dirs[norm(p)] ?? [],
    listFiles: (p) =>
      Object.keys(files)
        .filter((f) => f.startsWith(`${norm(p)}/`) && !f.slice(norm(p).length + 1).includes("/"))
        .map((f) => f.slice(norm(p).length + 1)),
  });

  it("detects a Spring Boot Maven app and forces the port", () => {
    const targets = detectSmokeTargets("/app", smokeFs({
      "/app/pom.xml": "<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>",
    }));
    assert.equal(targets.length, 1);
    assert.ok(targets[0].args.includes("spring-boot:run"));
    // application.properties may set a random or env-driven port; the CLI
    // override is immune to profile juggling.
    assert.ok(targets[0].args.some((a) => a.includes("--server.port=")));
    assert.ok(targets[0].probeUrl?.startsWith("http://127.0.0.1"));
  });

  it("gives the JVM a longer readiness budget than a JS dev server", () => {
    // Resolve + compile + boot a JVM far exceeds the 30s that is generous
    // for vite; treating that as a crash would fail a healthy app.
    const [target] = detectSmokeTargets("/app", smokeFs({
      "/app/pom.xml": "<project><artifactId>x</artifactId><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></project>",
    }));
    assert.ok((target.minTimeoutMs ?? 0) >= 60000);
  });

  it("detects a Gradle Spring Boot app via bootRun", () => {
    const [target] = detectSmokeTargets("/app", smokeFs({
      "/app/build.gradle": 'plugins { id "org.springframework.boot" version "3.3.0" }',
    }));
    assert.ok(target.args.includes("bootRun"));
    assert.ok(target.args.some((a) => a.startsWith("--args=")));
  });

  it("prefers the wrapper when the project ships one", () => {
    const [target] = detectSmokeTargets("/app", smokeFs({
      "/app/pom.xml": "<project><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></project>",
      [`/app/${MVNW}`]: "#!/bin/sh",
    }));
    assert.ok(norm(target.command).endsWith(MVNW));
  });

  it("ignores a plain library jar", () => {
    const targets = detectSmokeTargets("/app", smokeFs({
      "/app/pom.xml": "<project><artifactId>core</artifactId></project>",
    }));
    assert.deepEqual(targets, []);
  });

  it("ignores a multi-module aggregator", () => {
    // Running it would start nothing, or everything at once.
    const targets = detectSmokeTargets("/app", smokeFs({
      "/app/pom.xml": "<project><modules><module>api</module></modules><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></project>",
    }));
    assert.deepEqual(targets, []);
  });
});

describe("next steps — Java", () => {
  it("names the JDK version and recommends the wrapper when present", () => {
    const steps = buildSetupSteps([
      {
        path: "pom.xml",
        content: "<project><properties><java.version>21</java.version></properties><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></project>",
      },
      { path: "mvnw", content: "#!/bin/sh" },
    ] as any);
    const java = steps.find((s) => /Spring Boot|JVM/.test(s.text));
    assert.ok(java, "no JVM step produced");
    // A JDK 17 machine cannot build a release-21 project, and "invalid target
    // release" does not read as an environment problem.
    assert.ok(/JDK 21/.test(java!.text));
    assert.ok(java!.commands?.some((c) => c.startsWith("./mvnw")));
    assert.ok(java!.commands?.some((c) => c.includes("spring-boot:run")));
  });

  it("uses the bare tool when no wrapper was generated", () => {
    const steps = buildSetupSteps([
      { path: "build.gradle", content: 'plugins { id "org.springframework.boot" }' },
    ] as any);
    const java = steps.find((s) => /Spring Boot|JVM/.test(s.text));
    assert.ok(java!.commands?.every((c) => !c.includes("./gradlew")));
    assert.ok(java!.commands?.some((c) => c.includes("bootRun")));
  });

  it("adds a test step when a test framework is declared", () => {
    const steps = buildSetupSteps([
      { path: "pom.xml", content: "<project><dependency><artifactId>junit-jupiter</artifactId></dependency></project>" },
    ] as any);
    assert.ok(steps.some((s) => s.commands?.some((c) => /\btest\b/.test(c))));
  });

  it("produces no JVM steps for a project with no build file", () => {
    const steps = buildSetupSteps([{ path: "package.json", content: "{}" }] as any);
    assert.ok(!steps.some((s) => /mvn|gradle/.test(s.commands?.join(" ") ?? "")));
  });
});
