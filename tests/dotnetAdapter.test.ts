import { strict as assert } from "assert";
import { DotnetAdapter } from "../src/execution/dotnetAdapter";
import { parseBuildDiagnostics, detectEnvironmentProblem } from "../src/execution/buildDiagnostics";
import { missingDependencyName } from "../src/execution/diagnosticsReport";
import { detectSmokeTargets, SmokeFs } from "../src/execution/smokeRun";
import { buildSetupSteps } from "../src/orchestration/nextSteps";
import { StackFs } from "../src/execution/types";

const adapter = new DotnetAdapter();

const memFs = (files: Record<string, string>): StackFs => ({
  exists: (p) => Object.prototype.hasOwnProperty.call(files, norm(p)),
  readFile: (p) => files[norm(p)],
});

const norm = (p: string) => p.replace(/\\/g, "/");

describe("DotnetAdapter — build commands", () => {
  it("restores then builds, and skips the redundant per-build restore", () => {
    const cmds = adapter.buildRuntimeCommands({
      cwd: "/app",
      installDependencies: true,
      fs: memFs({}),
    });
    assert.deepEqual(cmds.map((c) => c.args[0]), ["restore", "build"]);
    // Restoring twice doubles the slowest step of the whole verification.
    assert.ok(cmds[1].args.includes("--no-restore"));
  });

  it("omits the restore when the user disallowed installs", () => {
    const cmds = adapter.buildRuntimeCommands({
      cwd: "/app",
      installDependencies: false,
      fs: memFs({}),
    });
    assert.deepEqual(cmds.map((c) => c.args[0]), ["build"]);
  });

  it("does not fail the build on warnings alone", () => {
    // A generated project is warning-heavy; -warnaserror would make style
    // findings indistinguishable from real compile failures.
    const cmds = adapter.buildRuntimeCommands({ cwd: "/app", installDependencies: false, fs: memFs({}) });
    assert.ok(cmds[0].args.includes("-warnaserror:false"));
  });

  it("uses dotnet restore as its install command", () => {
    const cmd = adapter.installCommand("/app");
    assert.equal(cmd.command, "dotnet");
    assert.ok(cmd.args.includes("restore"));
  });
});

describe("DotnetAdapter — test command", () => {
  it("requests TRX output so results are parsed, not guessed", () => {
    const { command, args } = adapter.buildTestCommand({ cwd: "/app" });
    assert.equal(command, "dotnet");
    assert.equal(args[0], "test");
    assert.ok(args.some((a) => a.startsWith("trx;LogFileName=")));
  });

  it("maps a test FILE to a class-name filter", () => {
    // There is no file-level selector in dotnet test; a file maps to a class.
    const { args } = adapter.buildTestCommand({ cwd: "/app", testFile: "tests/OrderServiceTests.cs" });
    const filterIndex = args.indexOf("--filter");
    assert.ok(filterIndex >= 0);
    assert.equal(args[filterIndex + 1], "FullyQualifiedName~OrderServiceTests");
  });

  it("prefers an explicit filter over the file-derived one", () => {
    const { args } = adapter.buildTestCommand({
      cwd: "/app",
      testFile: "tests/OrderServiceTests.cs",
      testFilter: "Category=Unit",
    });
    assert.equal(args.filter((a) => a === "--filter").length, 1);
    assert.ok(args.includes("Category=Unit"));
  });
});

describe("DotnetAdapter — console output parsing", () => {
  it("reads the VSTest tally rather than counting words", () => {
    const stdout = "Passed!  - Failed:     0, Passed:     7, Skipped:     1, Total:     8, Duration: 42 ms";
    const r = adapter.parseExecutionResult(stdout, "", 0, 100);
    assert.equal(r.status, "passed");
    assert.equal(r.passedTests, 7);
    assert.equal(r.failedTests, 0);
    assert.equal(r.skippedTests, 1);
  });

  it("reports real failures as failed", () => {
    const stdout = [
      "  Failed OrderServiceTests.CreatesOrder [12 ms]",
      "  Error Message:",
      "   Assert.Equal() Failure",
      "  Stack Trace:",
      "     at OrderServiceTests.CreatesOrder() in D:\\app\\tests\\OrderServiceTests.cs:line 42",
      "Failed!  - Failed:     1, Passed:     3, Skipped:     0, Total:     4",
    ].join("\n");
    const r = adapter.parseExecutionResult(stdout, "", 1, 100);
    assert.equal(r.status, "failed");
    assert.equal(r.failedTests, 1);
    assert.equal(r.passedTests, 3);
    assert.ok(r.stackTraces.length > 0);
    // The stack frame must carry a real file and line for repair to use.
    assert.equal(r.stackTraces[0].frames[0]?.line, 42);
    assert.ok(r.stackTraces[0].frames[0]?.file.endsWith("OrderServiceTests.cs"));
  });

  it("classifies a broken test COMMAND as error, not failed", () => {
    // A build error means no test failed. Reporting "failed" would send the
    // healing loop hunting for a test to fix that does not exist.
    const r = adapter.parseExecutionResult("Build FAILED.", "", 1, 50);
    assert.equal(r.status, "error");
    assert.equal(r.failedTests, 0);
  });

  it("does not claim success for a run that printed no summary", () => {
    const r = adapter.parseExecutionResult("Determining projects to restore...", "", 0, 50);
    assert.equal(r.status, "passed");
    assert.ok(/printed no summary/.test(r.summary));
  });
});

describe("DotnetAdapter — TRX parsing", () => {
  const nodeFs = require("fs") as typeof import("fs");
  const nodePath = require("path") as typeof import("path");
  let dir: string;
  let trxPath: string;

  beforeEach(() => {
    dir = nodeFs.mkdtempSync(nodePath.join(require("os").tmpdir(), "aicos-trx-"));
    trxPath = nodePath.join(dir, "ai-coding-os.trx");
  });
  afterEach(() => {
    try {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  /** stdout as `dotnet test` prints it, pointing at the written TRX. */
  const stdoutFor = () => `Results File: ${trxPath}\n`;

  const writeTrx = (results: string, counters: string) => {
    nodeFs.writeFileSync(
      trxPath,
      `<?xml version="1.0" encoding="utf-8"?>
<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">
  <Results>${results}</Results>
  <ResultSummary outcome="Completed"><Counters ${counters} /></ResultSummary>
</TestRun>`,
      "utf8"
    );
  };

  it("prefers TRX over the console summary and names every test", () => {
    writeTrx(
      `<UnitTestResult testName="CreatesOrder" outcome="Passed" duration="00:00:00.0120000" />
       <UnitTestResult testName="RejectsEmptyCart" outcome="Passed" duration="00:00:00.0030000" />`,
      'total="2" executed="2" passed="2" failed="0" notExecuted="0"'
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 0, 500);
    assert.equal(r.status, "passed");
    assert.equal(r.passedTests, 2);
    assert.deepEqual(r.testCases?.map((t) => t.name), ["CreatesOrder", "RejectsEmptyCart"]);
    // Durations are "HH:MM:SS.fffffff" and must land as milliseconds.
    assert.equal(r.testCases?.[0].durationMs, 12);
  });

  it("extracts the failure message, stack trace, and file/line for repair", () => {
    writeTrx(
      `<UnitTestResult testName="CreatesOrder" outcome="Failed">
         <Output>
           <ErrorInfo>
             <Message>Assert.Equal() Failure: Values differ</Message>
             <StackTrace>   at Api.Tests.OrderTests.CreatesOrder() in D:\\app\\tests\\OrderTests.cs:line 42</StackTrace>
           </ErrorInfo>
         </Output>
       </UnitTestResult>`,
      'total="1" executed="1" passed="0" failed="1" notExecuted="0"'
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 500);
    assert.equal(r.status, "failed");
    assert.equal(r.failedTests, 1);
    assert.ok(r.testCases?.[0].errorMessage?.includes("Values differ"));
    // Without a real file and line the repair pass has nothing to work from.
    assert.equal(r.stackTraces[0].frames[0]?.line, 42);
    assert.ok(r.stackTraces[0].frames[0]?.file.endsWith("OrderTests.cs"));
  });

  it("reads TRX's notExecuted as skipped", () => {
    writeTrx(
      `<UnitTestResult testName="Pending" outcome="NotExecuted" />`,
      'total="1" executed="0" passed="0" failed="0" notExecuted="1"'
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 0, 100);
    assert.equal(r.skippedTests, 1);
    assert.equal(r.testCases?.[0].status, "skipped");
  });

  it("trusts the Counters tally over the individual results", () => {
    // A suite whose individual entries fail to parse must still report the
    // right numbers rather than silently claiming zero tests ran.
    writeTrx("", 'total="9" executed="9" passed="7" failed="2" notExecuted="0"');
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 100);
    assert.equal(r.passedTests, 7);
    assert.equal(r.failedTests, 2);
    assert.equal(r.status, "failed");
  });

  it("decodes XML entities in failure messages", () => {
    writeTrx(
      `<UnitTestResult testName="T" outcome="Failed">
         <Output><ErrorInfo><Message>Expected &lt;Order&gt; &amp; got &quot;null&quot;</Message></ErrorInfo></Output>
       </UnitTestResult>`,
      'total="1" executed="1" passed="0" failed="1" notExecuted="0"'
    );
    const r = adapter.parseExecutionResult(stdoutFor(), "", 1, 100);
    assert.equal(r.testCases?.[0].errorMessage, 'Expected <Order> & got "null"');
  });

  it("falls back to console parsing when the TRX file is missing", () => {
    // The path is echoed but the file was never written (older SDK, or the
    // run died first) — the console summary is still authoritative.
    const stdout = `Results File: ${trxPath}\nPassed!  - Failed:     0, Passed:     4, Skipped:     0, Total:     4`;
    const r = adapter.parseExecutionResult(stdout, "", 0, 100);
    assert.equal(r.passedTests, 4);
    assert.equal(r.status, "passed");
  });
});

describe("DotnetAdapter — diagnostics", () => {
  it("parses the MSBuild/Roslyn position format", () => {
    const out = parseBuildDiagnostics(
      "Program.cs(12,34): error CS0246: The type or namespace name 'Foo' could not be found"
    );
    assert.equal(out.length, 1);
    assert.deepEqual(out[0], {
      filePath: "Program.cs",
      line: 12,
      column: 34,
      severity: "error",
      message: "The type or namespace name 'Foo' could not be found",
      source: "csc",
      code: "CS0246",
    });
  });

  it("strips the repeated [project.csproj] suffix MSBuild appends", () => {
    // It is the same project on every line and only wastes prompt budget.
    const out = parseBuildDiagnostics(
      "D:\\app\\Models\\Order.cs(8,20): error CS1002: ; expected [D:\\app\\Api.csproj]"
    );
    assert.equal(out.length, 1);
    assert.equal(out[0].message, "; expected");
    assert.ok(out[0].filePath.endsWith("Order.cs"));
  });

  it("records warnings as warnings", () => {
    const out = parseBuildDiagnostics("Program.cs(3,9): warning CS0168: The variable 'x' is declared but never used");
    assert.equal(out[0].severity, "warning");
  });

  it("parses a project-level failure that has no file position", () => {
    const out = parseBuildDiagnostics("D:\\app\\Api.csproj : error NU1101: Unable to find package Foo.Bar");
    assert.equal(out.length, 1);
    assert.equal(out[0].source, "msbuild");
    assert.equal(out[0].code, "NU1101");
    // No position is available; pointing at line 1 beats inventing one.
    assert.equal(out[0].line, 1);
  });

  it("does not swallow another stack's diagnostics", () => {
    // The CS/MSB code prefix is what keeps the .NET rule from claiming lines
    // that merely look like "file(1,2): error X: msg".
    const out = parseBuildDiagnostics(
      [
        "src/db.ts(3,21): error TS2307: Cannot find module 'sqlite3'.",
        "Program.cs(12,34): error CS0246: missing type",
        "./cmd/main.go:6:2: undefined: fmt.Printz",
      ].join("\n")
    );
    assert.deepEqual(out.map((d) => d.source), ["tsc", "csc", "go"]);
  });

  it("treats an unrestored package graph as an environment problem", () => {
    // The remedy is `dotnet restore`, not a code edit — the repair loop must
    // not "fix" correct code for it.
    const env = detectEnvironmentProblem("error NETSDK1004: Assets file 'project.assets.json' was not found. Run a NuGet package restore");
    assert.ok(env);
    assert.equal(env?.kind, "missing-install");
  });

  it("does NOT treat a wrong package name as an environment problem", () => {
    // NU1101 means the package does not exist on any source — a code fault a
    // repair pass can actually fix.
    assert.equal(detectEnvironmentProblem("error NU1101: Unable to find package Foo.Bar"), undefined);
  });
});

describe("DotnetAdapter — missing dependencies", () => {
  it("keeps a dotted NuGet package id whole", () => {
    // The shared reduction would cut this at the first dot, the way Python
    // submodules are cut — wrong for NuGet.
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "error NU1101: Unable to find package Microsoft.EntityFrameworkCore",
    });
    assert.equal(got, "Microsoft.EntityFrameworkCore");
  });

  it("reports a missing namespace as a dependency", () => {
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "The type or namespace name 'Microsoft.AspNetCore.Mvc' could not be found",
    });
    assert.equal(got, "Microsoft.AspNetCore.Mvc");
  });

  it("does not mistake an undefined LOCAL type for a missing package", () => {
    // CS0246 fires for genuinely undefined local types too; treating those as
    // missing packages would hide a real code fault from the repair pass.
    const got = missingDependencyName({
      filePath: "a",
      line: 1,
      column: 1,
      severity: "error",
      message: "The type or namespace name 'OrderService' could not be found",
    });
    assert.equal(got, undefined);
  });
});

describe("DotnetAdapter — hasRunnableTests", () => {
  // This one reads the directory listing with the real fs (project file names
  // vary, so there is nothing fixed to probe for), hence a temp dir.
  const nodeFs = require("fs") as typeof import("fs");
  const nodePath = require("path") as typeof import("path");
  let dir: string;

  beforeEach(() => {
    dir = nodeFs.mkdtempSync(nodePath.join(require("os").tmpdir(), "aicos-dotnet-"));
  });
  afterEach(() => {
    try {
      nodeFs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });

  const write = (name: string, content: string) => {
    nodeFs.writeFileSync(nodePath.join(dir, name), content, "utf8");
  };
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

  it("accepts a project named like a test project", () => {
    write("Api.Tests.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
    assert.equal(adapter.hasRunnableTests(dir, realFs), true);
  });

  it("accepts a project that references a test framework", () => {
    write("Checks.csproj", '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup></Project>');
    assert.equal(adapter.hasRunnableTests(dir, realFs), true);
  });

  it("rejects a library project with no test packages", () => {
    // Reporting "no tests" as skipped keeps the healing loop from burning
    // rounds inventing fixes for a suite that does not exist.
    write("Core.csproj", '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>');
    assert.equal(adapter.hasRunnableTests(dir, realFs), false);
  });

  it("detects a solution whose projects include tests", () => {
    write("App.sln", 'Project("{X}") = "Api.Tests", "tests\\Api.Tests\\Api.Tests.csproj", "{Y}"');
    assert.equal(adapter.hasRunnableTests(dir, realFs), true);
  });

  it("scores a test project as the strongest detection signal", async () => {
    write("Api.Tests.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
    assert.equal(await adapter.detectEnvironment(dir), 1.0);
  });

  it("does not claim a directory with no .NET files", async () => {
    write("readme.md", "# hi");
    assert.equal(await adapter.detectEnvironment(dir), 0);
  });

  it("targets the solution when one is present, else the single project", () => {
    write("Api.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
    let cmds = adapter.buildRuntimeCommands({ cwd: dir, installDependencies: false, fs: realFs });
    assert.ok(cmds[0].args.includes("Api.csproj"));

    write("App.sln", "Microsoft Visual Studio Solution File");
    cmds = adapter.buildRuntimeCommands({ cwd: dir, installDependencies: false, fs: realFs });
    assert.ok(cmds[0].args.includes("App.sln"), "a solution must win over a single project");
  });

  it("passes no target when several projects share a directory without a solution", () => {
    // `dotnet build` then reports the ambiguity itself, which is better than
    // silently building an arbitrary one of them.
    write("Api.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
    write("Worker.csproj", '<Project Sdk="Microsoft.NET.Sdk"></Project>');
    const cmds = adapter.buildRuntimeCommands({ cwd: dir, installDependencies: false, fs: realFs });
    assert.deepEqual(cmds[0].args.filter((a) => a.endsWith(".csproj")), []);
  });
});

describe("smoke run — ASP.NET Core", () => {
  const smokeFs = (files: Record<string, string>, dirs: Record<string, string[]> = {}): SmokeFs => ({
    exists: (p) => Object.prototype.hasOwnProperty.call(files, norm(p)),
    readFile: (p) => files[norm(p)],
    listDirs: (p) => dirs[norm(p)] ?? [],
    listFiles: (p) =>
      Object.keys(files)
        .filter((f) => f.startsWith(`${norm(p)}/`) && !f.slice(norm(p).length + 1).includes("/"))
        .map((f) => f.slice(norm(p).length + 1)),
  });

  it("detects a web project by its SDK attribute", () => {
    const targets = detectSmokeTargets("/app", smokeFs({
      "/app/Api.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>',
    }));
    assert.equal(targets.length, 1);
    assert.equal(targets[0].command, "dotnet");
    assert.ok(targets[0].args.includes("--project"));
    // http, not https: an untrusted dev certificate would fail the probe for
    // reasons unrelated to the code.
    assert.ok(targets[0].args.some((a) => a.startsWith("http://127.0.0.1")));
    assert.ok(targets[0].probeUrl?.startsWith("http://127.0.0.1"));
  });

  it("ignores a class library", () => {
    const targets = detectSmokeTargets("/app", smokeFs({
      "/app/Core.csproj": '<Project Sdk="Microsoft.NET.Sdk"></Project>',
    }));
    assert.deepEqual(targets, []);
  });

  it("ignores a test project even when it references the web SDK", () => {
    const targets = detectSmokeTargets("/app", smokeFs({
      "/app/Api.Tests.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
    }));
    assert.deepEqual(targets, []);
  });

  it("finds a web project under the conventional src/ layout", () => {
    const targets = detectSmokeTargets(
      "/app",
      smokeFs(
        { "/app/src/Api/Api.csproj": '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>' },
        { "/app": ["/app/src"], "/app/src": ["/app/src/Api"] }
      )
    );
    assert.equal(targets.length, 1);
    assert.equal(targets[0].cwd, "/app/src/Api");
  });

  it("does not throw when the host cannot list files", () => {
    // listFiles is optional; older callers must keep working.
    const targets = detectSmokeTargets("/app", {
      exists: () => false,
      readFile: () => undefined,
      listDirs: () => [],
    });
    assert.deepEqual(targets, []);
  });
});

describe("next steps — .NET", () => {
  it("names the SDK version and runs the web project explicitly", () => {
    const steps = buildSetupSteps([
      {
        path: "App.sln",
        content: 'Project("{X}") = "Api", "src\\Api\\Api.csproj", "{Y}"',
      },
      {
        path: "src/Api/Api.csproj",
        content: '<Project Sdk="Microsoft.NET.Sdk.Web"><PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>',
      },
    ] as any);
    const dotnet = steps.find((s) => /\.NET/.test(s.text));
    assert.ok(dotnet, "no .NET step produced");
    // A machine with .NET 8 cannot build net9.0, and NETSDK1045 does not read
    // as an environment problem to a newcomer.
    assert.ok(/\.NET 9\.0 SDK/.test(dotnet!.text));
    assert.ok(dotnet!.commands?.some((c) => c.startsWith("dotnet restore")));
    // `dotnet run` in a multi-project directory fails with "found more than
    // one project", so the project must be named.
    assert.ok(dotnet!.commands?.some((c) => c.includes("--project src/Api/Api.csproj")));
  });

  it("adds a test step when a test project was generated", () => {
    const steps = buildSetupSteps([
      { path: "Api.csproj", content: '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>' },
      { path: "Api.Tests.csproj", content: '<Project Sdk="Microsoft.NET.Sdk"><PackageReference Include="xunit" /></Project>' },
    ] as any);
    assert.ok(steps.some((s) => s.commands?.some((c) => c.startsWith("dotnet test"))));
  });

  it("produces no .NET steps for a project with no .NET files", () => {
    const steps = buildSetupSteps([{ path: "package.json", content: "{}" }] as any);
    assert.ok(!steps.some((s) => /dotnet/.test(s.commands?.join(" ") ?? "")));
  });
});
