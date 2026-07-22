import * as fs from "fs";
import * as path from "path";
import { LanguageAdapter, RunTestOptions, TestExecutionResult, StackTrace, TestCase } from "./types";

/**
 * PythonAdapter — runs tests for Python projects using pytest.
 *
 * Uses `pytest --json-report` (requires pytest-json-report plugin) for
 * structured output. Falls back to parsing stdout text if the plugin
 * isn't installed.
 *
 * Also supports `python -m unittest discover` as a fallback.
 */
export class PythonAdapter implements LanguageAdapter {
  readonly language = "python";

  async detectEnvironment(cwd: string): Promise<number> {
    // Check for pytest config / requirements
    const reqPath = path.join(cwd, "requirements.txt");
    const pyprojectPath = path.join(cwd, "pyproject.toml");
    const pytestIniPath = path.join(cwd, "pytest.ini");
    const conftestPath = path.join(cwd, "conftest.py");

    let score = 0;
    if (fs.existsSync(pytestIniPath) || fs.existsSync(conftestPath)) score = 1.0;
    if (fs.existsSync(pyprojectPath)) {
      try {
        const content = fs.readFileSync(pyprojectPath, "utf8");
        if (/pytest/i.test(content)) score = Math.max(score, 0.9);
      } catch { /* ignore */ }
    }
    if (fs.existsSync(reqPath)) {
      try {
        const content = fs.readFileSync(reqPath, "utf8");
        if (/pytest/i.test(content)) score = Math.max(score, 0.9);
      } catch { /* ignore */ }
    }
    // Check for test_*.py files
    if (score === 0) {
      const testFiles = this.findTestFiles(cwd);
      if (testFiles.length > 0) score = 0.5;
    }
    return score;
  }

  buildTestCommand(opts: RunTestOptions): { command: string; args: string[] } {
    const pythonCmd = this.detectPythonCmd(opts.cwd);

    // Try pytest with JSON report
    if (opts.jsonOutput !== false) {
      const reportPath = path.join(opts.cwd, ".pytest-results.json");
      return {
        command: pythonCmd,
        args: [
          "-m", "pytest",
          "--json-report", `--json-report-file=${reportPath}`,
          ...(opts.testFile ? [opts.testFile] : []),
          ...(opts.testFilter ? ["-k", opts.testFilter] : []),
          "-v",
        ],
      };
    }

    // Plain pytest
    return {
      command: pythonCmd,
      args: [
        "-m", "pytest",
        ...(opts.testFile ? [opts.testFile] : []),
        ...(opts.testFilter ? ["-k", opts.testFilter] : []),
        "-v",
      ],
    };
  }

  parseExecutionResult(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    // Try to parse pytest JSON report
    const jsonResult = this.tryParsePytestJson(stdout, stderr, exitCode, durationMs);
    if (jsonResult) return jsonResult;

    // Fallback: parse text output
    return this.parseTextOutput(stdout, stderr, exitCode, durationMs);
  }

  /** Detect the Python executable. */
  private detectPythonCmd(cwd: string): string {
    // Check for virtualenv
    const venvPython = path.join(cwd, "venv", "bin", "python");
    const venvPythonWin = path.join(cwd, "venv", "Scripts", "python.exe");
    const envPython = path.join(cwd, ".venv", "bin", "python");
    const envPythonWin = path.join(cwd, ".venv", "Scripts", "python.exe");
    if (fs.existsSync(venvPython)) return venvPython;
    if (fs.existsSync(venvPythonWin)) return venvPythonWin;
    if (fs.existsSync(envPython)) return envPython;
    if (fs.existsSync(envPythonWin)) return envPythonWin;
    return "python";
  }

  /** Parse pytest JSON report output. */
  private tryParsePytestJson(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult | undefined {
    try {
      // The JSON report is written to a file, but pytest also prints a summary to stdout.
      // We try to parse the summary from stdout first.
      const passed = (stdout.match(/(\d+) passed/g) || [])[0]?.match(/\d+/)?.[0] ?? 0;
      const failed = (stdout.match(/(\d+) failed/g) || [])[0]?.match(/\d+/)?.[0] ?? 0;
      const skipped = (stdout.match(/(\d+) skipped/g) || [])[0]?.match(/\d+/)?.[0] ?? 0;
      const errors = (stdout.match(/(\d+) error/g) || [])[0]?.match(/\d+/)?.[0] ?? 0;

      // Extract individual test results from verbose output
      const testCases: TestCase[] = [];
      const testLineRegex = /^(PASSED|FAILED|ERROR|SKIPPED)\s+(.+?::(.+?))\s*(?:\[(.+)\])?$/gm;
      let match;
      while ((match = testLineRegex.exec(stdout)) !== null) {
        const status = match[1].toLowerCase() as TestCase["status"];
        testCases.push({
          name: match[3],
          suite: match[2],
          status,
          file: match[2].split("::")[0],
        });
      }

      // Extract stack traces from failure blocks
      const stackTraces: StackTrace[] = [];
      const failureRegex = /_{5,}\s*\n\s*(.+?)\s*_{5,}/gs;
      let failMatch;
      while ((failMatch = failureRegex.exec(stdout)) !== null) {
        const raw = failMatch[1];
        const errorType = (raw.match(/^(\w+(?:Error|Exception)):/) || [, "Error"])[1];
        const message = raw.split("\n")[0].replace(/^\w+:\s*/, "").trim();
        const frames: StackTrace["frames"] = [];
        const frameRegex = /File\s+"(.+?)",\s+line\s+(\d+),\s+in\s+(\S+)/g;
        let frameMatch;
        while ((frameMatch = frameRegex.exec(raw)) !== null) {
          frames.push({
            file: frameMatch[1],
            line: parseInt(frameMatch[2], 10),
            function: frameMatch[3],
          });
        }
        stackTraces.push({ message, errorType, frames, raw });
      }

      const totalFailed = parseInt(String(failed), 10) + parseInt(String(errors), 10);
      const status = totalFailed > 0 ? "failed" : parseInt(String(passed), 10) > 0 ? "passed" : "skipped";

      return {
        status,
        passedTests: parseInt(String(passed), 10),
        failedTests: totalFailed,
        skippedTests: parseInt(String(skipped), 10),
        stdout,
        stderr,
        exitCode,
        testCases,
        stackTraces,
        errorType: stackTraces[0]?.errorType,
        summary: `${passed} passed, ${failed} failed, ${skipped} skipped, ${errors} errors`,
        durationMs,
      };
    } catch {
      return undefined;
    }
  }

  /** Fallback: parse text output. */
  private parseTextOutput(stdout: string, stderr: string, exitCode: number, durationMs: number): TestExecutionResult {
    const passed = (stdout.match(/passed/g) || []).length;
    const failed = (stdout.match(/failed|FAILED/g) || []).length;
    const stackTraces: StackTrace[] = [];

    // Extract Python tracebacks
    const tracebackRegex = /Traceback \(most recent call last\):\n([\s\S]*?)(?=\n_{5,}|\n$|$)/g;
    let match;
    while ((match = tracebackRegex.exec(stderr + stdout)) !== null) {
      const raw = match[0];
      const errorLine = raw.split("\n").filter((l) => l.trim() && !l.startsWith(" ")).pop() || "";
      const errorType = (errorLine.match(/^(\w+(?:Error|Exception)):/) || [, "Error"])[1];
      const message = errorLine.replace(/^\w+:\s*/, "").trim();
      const frames: StackTrace["frames"] = [];
      const frameRegex = /File\s+"(.+?)",\s+line\s+(\d+),\s+in\s+(\S+)/g;
      let frameMatch;
      while ((frameMatch = frameRegex.exec(raw)) !== null) {
        frames.push({
          file: frameMatch[1],
          line: parseInt(frameMatch[2], 10),
          function: frameMatch[3],
        });
      }
      stackTraces.push({ message, errorType, frames, raw });
    }

    const status = exitCode === 0 ? "passed" : failed > 0 ? "failed" : "error";
    return {
      status,
      passedTests: passed,
      failedTests: failed,
      skippedTests: 0,
      stdout,
      stderr,
      exitCode,
      stackTraces,
      errorType: stackTraces[0]?.errorType,
      summary: `${passed} passed, ${failed} failed`,
      durationMs,
    };
  }

  /** Find test_*.py files in the directory. */
  private findTestFiles(dir: string, depth = 0): string[] {
    if (depth > 2) return [];
    const out: string[] = [];
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "__pycache__") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...this.findTestFiles(full, depth + 1));
        } else if (entry.isFile() && /^test_.*\.py$/.test(entry.name)) {
          out.push(full);
        }
      }
    } catch {
      // ignore
    }
    return out;
  }
}
