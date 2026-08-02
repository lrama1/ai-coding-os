/**
 * Smoke-run verification — boot the generated app briefly and see if it lives.
 *
 * Build/typecheck/tests all pass on a project that still dies on
 * `npm run dev`: a bad runtime import, a missing env var read at startup, a
 * port already parsed as NaN. None of those are compiler diagnostics, and a
 * generated project rarely has the integration test that would catch them.
 * This module starts each detected entrypoint, waits for readiness (a URL in
 * the output or the inferred port answering), optionally probes it over
 * HTTP, then kills the whole process tree.
 *
 * Detection and output parsing are pure functions (unit tested); only
 * `runSmokeTargets` touches processes and sockets.
 */

import * as path from "path";
import { detectPackageManager } from "./packageManager";

export interface SmokeTarget {
  /** Directory the command runs from. */
  cwd: string;
  command: string;
  args: string[];
  /** Human-readable name for reports ("client dev server"). */
  label: string;
  /** URL to probe once the process looks ready; undefined = liveness only. */
  probeUrl?: string;
  /**
   * Minimum readiness budget in ms, when this stack needs longer than the
   * configured default. `spring-boot:run` resolves dependencies, compiles,
   * and boots a JVM before it binds a port — comfortably past the 30s that
   * is generous for vite. Treating that as a crash would report a healthy
   * app as broken. Only ever RAISES the budget, never lowers it.
   */
  minTimeoutMs?: number;
}

export interface SmokeCheck {
  label: string;
  cwd: string;
  command: string;
  status: "passed" | "failed";
  /** What happened: HTTP status, crash output tail, or timeout note. */
  detail: string;
  /** Whether this target is a backend (server) or frontend (client). */
  role?: "server" | "client" | "unknown";
  /** Directory where this target's artifacts were written, when enabled. */
  artifactDir?: string;
  /** Saved probe evidence (request URL + HTTP status), when a probe ran. */
  probeUrl?: string;
}

export interface SmokeRunResult {
  status: "passed" | "failed" | "skipped";
  summary: string;
  checks: SmokeCheck[];
  /** Root directory holding all per-target artifact dirs, when enabled. */
  artifactDir?: string;
  /**
   * Present only when `keepAlive: true` was passed — kills every target
   * process tree. The caller MUST call it once post-smoke work (e.g.
   * browser capture) is done. Safe to call more than once.
   */
  killAll?: () => void;
  /** Browser capture (screenshot/console) results, when enabled. */
  capture?: import("./browserCapture").CaptureResult[];
}

/**
 * Classify a target as a backend server or a frontend client. Backends are
 * booted first and kept alive so a client that calls them can be verified
 * against a live API; a client with no live backend is exactly the "it
 * started but showed a blank error page" gap this closes.
 *
 * Pure + exported for tests. Heuristic by label/command, which is all
 * detection gives us.
 */
export function targetRole(target: SmokeTarget): "server" | "client" | "unknown" {
  const text = `${target.label} ${target.command} ${target.args.join(" ")}`.toLowerCase();
  if (/\b(uvicorn|flask|dotnet run|spring-boot|bootrun|express|fastify|koa|hapi|nest|hono|gunicorn)\b/.test(text)) return "server";
  if (/\b(vite|next|nuxt|astro|remix|webpack|preview)\b/.test(text)) return "client";
  // A node/tsx script that runs a server framework reads as a server.
  if (/\b(node|tsx|ts-node|nodemon)\b/.test(text) && /\b(server|api|index)\b/.test(text)) return "server";
  return "unknown";
}

/**
 * Order targets so backends boot before frontends. Stable within a role so
 * detection order is preserved. Pure + exported for tests.
 */
export function orderTargetsByDependency(targets: SmokeTarget[]): SmokeTarget[] {
  const rank = (t: SmokeTarget) => {
    const r = targetRole(t);
    return r === "server" ? 0 : r === "unknown" ? 1 : 2; // server < unknown < client
  };
  return [...targets].sort((a, b) => rank(a) - rank(b));
}

/** Filesystem access shim so detection stays unit-testable. */
export interface SmokeFs {
  exists(p: string): boolean;
  readFile(p: string): string | undefined;
  /** Immediate subdirectory names of `p` (not recursive). */
  listDirs(p: string): string[];
  /**
   * Immediate file names (not paths) of `p`. Optional: only needed for
   * stacks whose entry manifest has a variable name (`Api.csproj`), so
   * existing callers keep working — those stacks are simply not detected.
   */
  listFiles?(p: string): string[];
}

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "out", ".venv", "venv", "coverage", ".next",
  // .NET build output; every project has both and neither holds sources.
  "bin", "obj",
]);

/**
 * Find the app entrypoints worth smoke-testing.
 *
 * JS/TS: any package.json with a `dev`/`start`/`preview` script that looks
 * like a server (long-lived). Python: uvicorn/flask apps named by
 * requirements.txt + a conventional entry file. .NET: a project whose SDK is
 * Microsoft.NET.Sdk.Web. Static CLIs and libraries are skipped — a process
 * that is SUPPOSED to exit immediately cannot fail a liveness check fairly.
 */
export function detectSmokeTargets(root: string, fs: SmokeFs): SmokeTarget[] {
  const targets: SmokeTarget[] = [];
  const dirs = [root, ...fs.listDirs(root).filter((d) => !SKIP_DIRS.has(path.basename(d)))];
  // One level deeper for packages/apps monorepo layouts. `src` is the
  // conventional .NET solution layout (src/Api, src/Web).
  for (const dir of [...dirs]) {
    const base = path.basename(dir).toLowerCase();
    if (base === "packages" || base === "apps" || base === "src") {
      dirs.push(...fs.listDirs(dir).filter((d) => !SKIP_DIRS.has(path.basename(d))));
    }
  }

  for (const dir of dirs) {
    const pkgPath = path.join(dir, "package.json");
    if (fs.exists(pkgPath)) {
      const target = jsTarget(root, dir, fs.readFile(pkgPath), fs);
      if (target) targets.push(target);
    }
    const reqPath = path.join(dir, "requirements.txt");
    if (fs.exists(reqPath)) {
      const target = pythonTarget(root, dir, fs.readFile(reqPath) ?? "", fs);
      if (target) targets.push(target);
    }
    const dotnet = dotnetTarget(root, dir, fs);
    if (dotnet) targets.push(dotnet);
    const java = springBootTarget(root, dir, fs);
    if (java) targets.push(java);
  }
  return targets;
}

/**
 * A Spring Boot application is smoke-testable; a plain library jar is not.
 * The marker is the Spring Boot build plugin (Maven's
 * `spring-boot-maven-plugin` / the `spring-boot-starter-web` dependency, or
 * Gradle's `org.springframework.boot` plugin), which is what every generated
 * Spring project declares.
 *
 * Smoke-testing Spring carries MORE weight than it does for other stacks:
 * Spring wires itself by annotation and component scanning, so a `@Service`
 * that is never picked up compiles perfectly and fails only at startup. The
 * build gate cannot see that class of bug at all — booting the app is the
 * only thing that can.
 *
 * The port is forced rather than read from application.properties: that file
 * may set a random or environment-driven port, and overriding on the command
 * line is both simpler and immune to profile juggling.
 */
function springBootTarget(root: string, dir: string, fs: SmokeFs): SmokeTarget | undefined {
  const pom = fs.readFile(path.join(dir, "pom.xml"));
  const gradle =
    fs.readFile(path.join(dir, "build.gradle")) ?? fs.readFile(path.join(dir, "build.gradle.kts"));
  const manifest = pom ?? gradle;
  if (!manifest) return undefined;
  const isSpringBoot =
    /spring-boot-maven-plugin|spring-boot-starter-web|spring-boot-starter-webflux|org\.springframework\.boot/i.test(
      manifest
    );
  if (!isSpringBoot) return undefined;
  // A multi-module aggregator delegates to its modules; running it would
  // start nothing (or everything at once).
  if (pom && /<modules>/i.test(pom)) return undefined;

  const port = 8125;
  const label = `${path.relative(root, dir) || "app"} (spring-boot:run)`;
  const probeUrl = `http://127.0.0.1:${port}/`;
  // Dependency resolution + compile + JVM boot. A cold Maven repository can
  // spend most of this on downloads alone.
  const minTimeoutMs = 120000;
  if (pom) {
    const command = fs.exists(path.join(dir, mavenWrapperName()))
      ? path.join(dir, mavenWrapperName())
      : "mvn";
    return {
      cwd: dir,
      command,
      args: [
        "spring-boot:run",
        "--batch-mode",
        `-Dspring-boot.run.arguments=--server.port=${port}`,
      ],
      label,
      probeUrl,
      minTimeoutMs,
    };
  }
  const command = fs.exists(path.join(dir, gradleWrapperName()))
    ? path.join(dir, gradleWrapperName())
    : "gradle";
  return {
    cwd: dir,
    command,
    args: ["bootRun", "--console=plain", `--args=--server.port=${port}`],
    label,
    probeUrl,
    minTimeoutMs,
  };
}

function mavenWrapperName(): string {
  return process.platform === "win32" ? "mvnw.cmd" : "mvnw";
}

function gradleWrapperName(): string {
  return process.platform === "win32" ? "gradlew.bat" : "gradlew";
}

/**
 * An ASP.NET Core web project is smoke-testable; a class library or console
 * app is not. The distinguishing marker is the project SDK
 * (`Microsoft.NET.Sdk.Web`), which is exactly what `dotnet new webapi`
 * writes — far more reliable than guessing from file names.
 *
 * Kestrel is told its URL explicitly rather than relying on
 * launchSettings.json: that file is developer-machine configuration, is
 * often absent in generated projects, and can bind https with a dev
 * certificate that has never been trusted here (which would fail the probe
 * for a reason that has nothing to do with the code).
 */
function dotnetTarget(root: string, dir: string, fs: SmokeFs): SmokeTarget | undefined {
  if (!fs.listFiles) return undefined;
  let entries: string[];
  try {
    entries = fs.listFiles(dir);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!/\.(cs|fs|vb)proj$/i.test(entry)) continue;
    // A test project references a web app but is not one; running it would
    // execute the suite a second time.
    if (/tests?\./i.test(entry)) continue;
    const content = fs.readFile(path.join(dir, entry));
    if (!content || !/Sdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/i.test(content)) continue;
    // A fixed uncommon port avoids colliding with whatever the user runs,
    // and http-only avoids the untrusted-dev-certificate failure mode.
    const port = 8124;
    return {
      cwd: dir,
      command: "dotnet",
      args: ["run", "--project", entry, "--urls", `http://127.0.0.1:${port}`],
      label: `${path.relative(root, dir) || entry.replace(/\.[^.]+$/, "")} (dotnet run)`,
      probeUrl: `http://127.0.0.1:${port}/`,
    };
  }
  return undefined;
}

function jsTarget(root: string, dir: string, pkgContent: string | undefined, fs: SmokeFs): SmokeTarget | undefined {
  let pkg: any;
  try {
    pkg = JSON.parse(pkgContent ?? "");
  } catch {
    return undefined;
  }
  const scripts: Record<string, string> = pkg?.scripts ?? {};
  // A workspace root whose scripts merely fan out to members would start
  // several servers under one process; smoke the members individually.
  if (pkg?.workspaces || /--recursive|-r\s+run|workspaces/.test(`${scripts.dev ?? ""}${scripts.start ?? ""}`)) {
    return undefined;
  }
  const scriptName = ["dev", "start", "preview"].find((name) => typeof scripts[name] === "string");
  if (!scriptName) return undefined;
  const script = scripts[scriptName];
  if (!looksLongLived(script, pkg)) return undefined;

  const pm = detectPackageManager(dir, { exists: fs.exists, readFile: fs.readFile });
  const port = inferJsPort(dir, script, pkg, fs);
  return {
    cwd: dir,
    command: pm,
    args: ["run", scriptName],
    label: `${pkg?.name ?? path.relative(root, dir) ?? "app"} (${scriptName})`,
    probeUrl: port ? `http://127.0.0.1:${port}/` : undefined,
  };
}

/** Whether a script plausibly starts a server rather than a one-shot task. */
function looksLongLived(script: string, pkg: any): boolean {
  const s = script.toLowerCase();
  if (/\b(vite|next|nuxt|astro|remix|webpack.+serve|serve|http-server)\b/.test(s)) return true;
  if (/\b(nodemon|tsx watch|ts-node-dev|node --watch)\b/.test(s)) return true;
  if (/\b(node|tsx|ts-node)\b/.test(s)) {
    // Direct node entry — long-lived if the project depends on a server framework.
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    return ["express", "fastify", "koa", "hapi", "@nestjs/core", "hono"].some((d) => d in deps);
  }
  return false;
}

/** Infer the port a JS dev server will bind, or undefined when unknowable. */
export function inferJsPort(dir: string, script: string, _pkg: any, fs: SmokeFs): number | undefined {
  // Explicit in the script wins: `vite --port 3001`, `PORT=4000 node …`
  const flag = script.match(/--port[=\s]+(\d{2,5})/);
  if (flag) return Number(flag[1]);
  const env = script.match(/\bPORT=(\d{2,5})\b/);
  if (env) return Number(env[1]);

  // Entry-file scan: `app.listen(3000)`, `const PORT = process.env.PORT || 4000`
  const entries = ["src/index.ts", "src/index.js", "src/server.ts", "src/server.js", "server.js", "index.js", "src/main.ts", "src/app.ts"];
  for (const entry of entries) {
    const content = fs.readFile(path.join(dir, entry));
    if (!content) continue;
    const listen = content.match(/listen\(\s*(\d{2,5})/) ?? content.match(/PORT\s*(?:\|\||\?\?)\s*(\d{2,5})/) ?? content.match(/PORT.*?=.*?(\d{4,5})/);
    if (listen) return Number(listen[1]);
  }

  // Vite config may set the port; otherwise the framework default.
  for (const cfg of ["vite.config.ts", "vite.config.js"]) {
    const content = fs.readFile(path.join(dir, cfg));
    const m = content?.match(/port:\s*(\d{2,5})/);
    if (m) return Number(m[1]);
  }
  const s = script.toLowerCase();
  if (/\bvite\b/.test(s)) return 5173;
  if (/\bnext\b/.test(s)) return 3000;
  if (/\bastro\b/.test(s)) return 4321;
  return undefined;
}

function pythonTarget(root: string, dir: string, requirements: string, fs: SmokeFs): SmokeTarget | undefined {
  const hasUvicorn = /(^|\n)\s*(uvicorn|fastapi)/i.test(requirements);
  const hasFlask = /(^|\n)\s*flask/i.test(requirements);
  if (!hasUvicorn && !hasFlask) return undefined;

  for (const entry of ["main.py", "app.py", "app/main.py", "src/main.py"]) {
    if (!fs.exists(path.join(dir, entry))) continue;
    const module = entry.replace(/\.py$/, "").replace(/\//g, ".");
    const label = `${path.relative(root, dir) || "api"} (${hasUvicorn ? "uvicorn" : "flask"})`;
    // A fixed uncommon port avoids colliding with whatever the user runs.
    const port = 8123;
    if (hasUvicorn) {
      return { cwd: dir, command: "python", args: ["-m", "uvicorn", `${module}:app`, "--port", String(port)], label, probeUrl: `http://127.0.0.1:${port}/` };
    }
    return { cwd: dir, command: "python", args: ["-m", "flask", "--app", module, "run", "--port", String(port)], label, probeUrl: `http://127.0.0.1:${port}/` };
  }
  return undefined;
}

/** First localhost URL a dev server prints ("Local: http://localhost:5173/"). */
export function urlFromOutput(output: string): string | undefined {
  const m = output.match(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d{2,5})?\/?\S*/i);
  if (!m) return undefined;
  // 0.0.0.0 binds everything but is not probeable on Windows — probe loopback.
  return m[0].replace(/^(https?:\/\/)0\.0\.0\.0/i, "$1127.0.0.1").replace(/[),.\]]+$/, "");
}

export interface SmokeRunOptions {
  /** Per-target budget: readiness wait + probe, in ms. */
  timeoutMs?: number;
  onProgress?: (message: string) => void;
  /** Aborts everything and kills live processes. */
  signal?: AbortSignal;
  /**
   * Root directory for verification artifacts. When set, each target writes
   * its full stdout/stderr log and a probe.json evidence file under
   * `<artifactDir>/<index>-<label>/`. Undefined = no artifacts written.
   */
  artifactDir?: string;
  /**
   * When true, target processes are NOT killed on return; the caller
   * receives a `killAll()` on the result and is responsible for calling it.
   * Used to keep apps alive for post-smoke browser capture (screenshots).
   * Default false (processes killed in a finally).
   */
  keepAlive?: boolean;
}

/**
 * Start every target, wait for readiness, probe, and ALWAYS kill the trees.
 *
 * Targets run CONCURRENTLY in dependency order: backend servers are booted
 * first and kept alive while frontend clients boot, so a client that calls
 * a local API is verified against a live backend rather than in isolation.
 * Every process is killed in a finally before this returns.
 *
 * Verdicts:
 *  - process exits before readiness → failed (a dev server must not exit)
 *  - HTTP response of any status → passed (404 still means the server runs;
 *    routing is the spec check's business, liveness is ours)
 *  - no port/URL discoverable but process alive at deadline → passed
 *  - connection refused at deadline → failed
 */
export async function runSmokeTargets(targets: SmokeTarget[], opts: SmokeRunOptions = {}): Promise<SmokeRunResult> {
  if (targets.length === 0) {
    return { status: "skipped", summary: "No smoke-testable app entrypoints detected.", checks: [] };
  }
  const timeoutMs = Math.max(3000, opts.timeoutMs ?? 30000);
  const ordered = orderTargetsByDependency(targets);
  const running: Array<{ kill: () => void }> = [];
  const readiness = new ReadinessTracker();
  // Pre-register every server so clients know what to wait on before any
  // target launches.
  const serverLabels = ordered.filter((t) => targetRole(t) === "server").map((t) => t.label);
  for (const label of serverLabels) readiness.register(label);
  // Clients block until every server has answered (or failed) — a client
  // probed before its API is up would fail for an infrastructure reason,
  // not a code reason.
  const serversReady = Promise.all(readiness.serverSignals(serverLabels)).then(() => undefined);

  try {
    const checks = await Promise.all(
      ordered.map(async (target, i) => {
        if (opts.signal?.aborted) {
          return cancelledCheck(target);
        }
        const budget = Math.max(timeoutMs, target.minTimeoutMs ?? 0);
        const artifactDir = opts.artifactDir
          ? path.join(opts.artifactDir, artifactDirName(i, target.label))
          : undefined;
        const role = targetRole(target);
        const ready = readiness.register(target.label);
        // Servers run unconstrained; clients await the servers first. The
        // wait is capped by the client's own budget inside runOneTarget, so
        // a server that never answers fails the client rather than hanging.
        const waitFor = role === "client" && serverLabels.length > 0 ? serversReady : undefined;
        const handle = await runOneTarget(target, budget, opts, artifactDir, ready, waitFor);
        running.push(handle);
        return handle.check;
      })
    );

    const failed = checks.filter((c) => c.status === "failed");
    const result: SmokeRunResult = {
      status: failed.length > 0 ? "failed" : "passed",
      summary:
        failed.length > 0
          ? `${failed.length} of ${checks.length} app(s) failed the smoke test: ${failed.map((f) => f.label).join(", ")}`
          : `${checks.length} app(s) started and responded.`,
      checks,
      artifactDir: opts.artifactDir,
    };
    if (opts.keepAlive) {
      let killed = false;
      result.killAll = () => {
        if (killed) return;
        killed = true;
        for (const r of running) r.kill();
      };
    }
    return result;
  } finally {
    if (!opts.keepAlive) {
      for (const r of running) r.kill();
    }
  }
}

function cancelledCheck(target: SmokeTarget): SmokeCheck {
  return {
    label: target.label,
    cwd: target.cwd,
    command: `${target.command} ${target.args.join(" ")}`,
    status: "failed",
    detail: "Cancelled by user.",
    role: targetRole(target),
  };
}

/** Filesystem-safe per-target artifact dir name. Pure for tests. */
export function artifactDirName(index: number, label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/\([^)]*\)/g, "") // drop the "(dev)"/"(uvicorn)" suffix
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "app";
  return `${String(index).padStart(2, "0")}-${slug}`;
}

interface TargetHandle {
  check: SmokeCheck;
  kill: () => void;
}

/** Settles once a target has answered its probe (or can never answer). */
interface ReadySignal {
  promise: Promise<void>;
  resolve: () => void;
}

function newReadySignal(): ReadySignal {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => (resolve = res));
  return { promise, resolve };
}

/**
 * Coordinates readiness across a concurrent batch: backend servers signal
 * when they first answer a probe; clients wait on every server's signal
 * before their own first probe, so a client is never verified against an
 * API that isn't up yet.
 */
class ReadinessTracker {
  private readonly signals = new Map<string, ReadySignal>();

  /** Register a target and return its signal (idempotent per label). */
  register(label: string): ReadySignal {
    let s = this.signals.get(label);
    if (!s) {
      s = newReadySignal();
      this.signals.set(label, s);
    }
    return s;
  }

  /** Signals of all registered server targets. */
  serverSignals(labels: string[]): Promise<void>[] {
    return labels.map((l) => this.register(l).promise);
  }
}

async function runOneTarget(
  target: SmokeTarget,
  timeoutMs: number,
  opts: SmokeRunOptions,
  artifactDir?: string,
  ready?: ReadySignal,
  waitFor?: Promise<void>
): Promise<TargetHandle> {
  const { spawn } = require("child_process") as typeof import("child_process");
  const commandText = `${target.command} ${target.args.join(" ")}`;
  const role = targetRole(target);
  const output: string[] = [];
  let outputBytes = 0;

  opts.onProgress?.(`Smoke test: starting ${target.label}…`);
  const child = spawn(commandText, {
    cwd: target.cwd,
    shell: true,
    windowsHide: true,
    env: { ...process.env, BROWSER: "none", CI: "1" }, // stop vite/next from opening a browser
  });
  const record = (chunk: Buffer) => {
    if (outputBytes > 64 * 1024) return;
    outputBytes += chunk.length;
    output.push(chunk.toString("utf8"));
  };
  child.stdout?.on("data", record);
  child.stderr?.on("data", record);

  let exited = false;
  let exitCode: number | null = null;
  child.on("exit", (code) => {
    exited = true;
    exitCode = code;
  });

  const kill = () => killProcessTree(child.pid);
  const onAbort = () => kill();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  const finish = (check: Omit<SmokeCheck, "role" | "artifactDir">, probedUrl?: string): TargetHandle => {
    const full: SmokeCheck = { ...check, role, artifactDir, probeUrl: probedUrl ?? check.probeUrl };
    writeArtifacts(artifactDir, target, commandText, output.join(""), full);
    // Settle readiness: a pass means the probe answered; a failure (crash or
    // deadline) means it never will — either way, waiting clients unblock.
    ready?.resolve();
    return { check: full, kill };
  };

  try {
    const deadline = Date.now() + timeoutMs;
    let probeUrl = target.probeUrl;
    // A client waits for its servers to answer before its own first probe,
    // but only up to its own deadline — a hung server must fail the client,
    // not stall it past the budget.
    let serversWaited = !waitFor;

    while (Date.now() < deadline) {
      if (opts.signal?.aborted) {
        return finish({ label: target.label, cwd: target.cwd, command: commandText, status: "failed", detail: "Cancelled by user." }, probeUrl);
      }
      if (exited) {
        const tail = output.join("").slice(-1500).trim();
        return finish({
          label: target.label,
          cwd: target.cwd,
          command: commandText,
          status: "failed",
          detail: `Process exited (code ${exitCode}) before serving.${tail ? `\n${tail}` : ""}`,
        }, probeUrl);
      }
      // Prefer the URL the server itself announces over the inferred one.
      const announced = urlFromOutput(output.join(""));
      if (announced) probeUrl = announced;

      if (!serversWaited) {
        // Block (within remaining budget) until servers answer or the
        // deadline passes, whichever first.
        const remaining = deadline - Date.now();
        await Promise.race([waitFor!, sleep(Math.max(0, remaining))]);
        serversWaited = true;
      }

      if (probeUrl) {
        const res = await tryProbe(probeUrl);
        if (res !== undefined) {
          return finish({
            label: target.label,
            cwd: target.cwd,
            command: commandText,
            status: "passed",
            detail: `HTTP ${res} from ${probeUrl}`,
          }, probeUrl);
        }
      }
      await sleep(500);
    }

    // Deadline reached with the process still alive.
    if (probeUrl) {
      return finish({
        label: target.label,
        cwd: target.cwd,
        command: commandText,
        status: "failed",
        detail: `Process is running but ${probeUrl} did not answer within ${Math.round(timeoutMs / 1000)}s.\n${output.join("").slice(-800).trim()}`,
      }, probeUrl);
    }
    return finish({
      label: target.label,
      cwd: target.cwd,
      command: commandText,
      status: "passed",
      detail: `Process stayed alive for ${Math.round(timeoutMs / 1000)}s (no port to probe).`,
    });
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    // Note: process is intentionally NOT killed here; the caller keeps it
    // alive across the batch and kills all trees in runSmokeTargets' finally.
  }
}

/**
 * Persist verification evidence for a target. Best-effort: a read-only or
 * failing filesystem must never fail the smoke run, so all writes are
 * wrapped. Writes the full captured log and a machine-readable probe record.
 */
function writeArtifacts(
  artifactDir: string | undefined,
  target: SmokeTarget,
  commandText: string,
  log: string,
  check: SmokeCheck
): void {
  if (!artifactDir) return;
  try {
    const fs = require("fs") as typeof import("fs");
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(
      path.join(artifactDir, "output.log"),
      `# ${target.label}\n# cwd: ${target.cwd}\n# command: ${commandText}\n# status: ${check.status}\n\n${log}`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(artifactDir, "probe.json"),
      JSON.stringify(
        {
          label: target.label,
          cwd: target.cwd,
          command: commandText,
          role: check.role,
          status: check.status,
          probeUrl: check.probeUrl,
          detail: check.detail,
          at: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf8"
    );
  } catch {
    // Artifacts are evidence, never a gate — ignore write failures.
  }
}

/** HTTP status code, or undefined when the server is not answering yet. */
async function tryProbe(url: string): Promise<number | undefined> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      const res = await fetch(url, { signal: controller.signal, redirect: "manual" });
      return res.status;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return undefined;
  }
}

/** Kill a process and its children; dev servers always spawn children. */
function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      const { exec } = require("child_process") as typeof import("child_process");
      exec(`taskkill /pid ${pid} /T /F`, () => undefined);
    } else {
      process.kill(-pid, "SIGTERM");
    }
  } catch {
    // Already dead.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Render the result for the verifier's report. */
export function formatSmokeReport(result: SmokeRunResult): string[] {
  const lines = ["### Smoke run (does the app actually start?)", `- Status: ${result.status}`, `- ${result.summary}`];
  if (result.artifactDir) {
    lines.push(`- Artifacts: \`${result.artifactDir}\``);
  }
  for (const check of result.checks) {
    const icon = check.status === "passed" ? "PASS" : "FAIL";
    const role = check.role && check.role !== "unknown" ? ` [${check.role}]` : "";
    lines.push(`- ${icon}:${role} ${check.label} — \`${check.command}\` (${check.cwd})`);
    if (check.probeUrl) {
      lines.push(`  - probed ${check.probeUrl}`);
    }
    if (check.status === "failed" && check.detail) {
      lines.push("```", check.detail.slice(0, 800), "```");
    } else if (check.detail) {
      lines.push(`  - ${check.detail.split("\n")[0]}`);
    }
    if (check.artifactDir) {
      lines.push(`  - evidence: \`${check.artifactDir}\``);
    }
  }
  if (result.capture && result.capture.length > 0) {
    const { formatCaptureReport } = require("./browserCapture") as typeof import("./browserCapture");
    lines.push("", ...formatCaptureReport(result.capture));
  }
  return lines;
}
