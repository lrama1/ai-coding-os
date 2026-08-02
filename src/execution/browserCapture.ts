/**
 * Browser capture — screenshot + console evidence for web smoke targets.
 *
 * "The server answered HTTP 200" proves the process is alive; it does not
 * prove the page rendered. This module drives the user's ALREADY-INSTALLED
 * Chrome/Edge over the Chrome DevTools Protocol (CDP) to capture a real
 * screenshot and the console output for each web target that passed its
 * smoke probe — no Playwright download, no bundled browser, no 200 MB
 * install on the user's machine.
 *
 * Design:
 *  - Browser-path detection and CDP message shaping are pure (unit tested).
 *  - Only the launch + CDP session touch processes/sockets; a failure here
 *    is reported, never thrown — a missing browser must not fail verification.
 *  - Requires Node >= 18 for the global fetch used to read the CDP target list.
 */

import * as path from "path";
import WebSocket from "ws";

/** A page to capture. */
export interface CaptureTarget {
  /** Human label, reused for the artifact dir name. */
  label: string;
  /** The URL the smoke probe already confirmed answers. */
  url: string;
  /** Directory to write screenshot.png / console.log into. */
  artifactDir: string;
}

export interface CaptureResult {
  label: string;
  url: string;
  status: "captured" | "failed" | "skipped";
  /** Absolute path to screenshot.png when captured. */
  screenshotPath?: string;
  /** Console lines (errors + warnings) captured during load. */
  consoleLines: string[];
  detail: string;
}

export interface CaptureOptions {
  /** How long to wait for load + settle, ms. Default 15000. */
  timeoutMs?: number;
  /** Extra settle time after load before the screenshot, ms. Default 1200. */
  settleMs?: number;
  signal?: AbortSignal;
}

/** Filesystem shim so detection stays unit-testable. */
export interface CaptureFs {
  exists(p: string): boolean;
}

/**
 * Candidate browser executables, in priority order. Edge ships with Windows
 * (always present on the target OS); Chrome and Chromium cover the rest.
 * Pure + exported for tests.
 */
export function browserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "win32") {
    const pf = env["PROGRAMFILES"] ?? "C:\\Program Files";
    const pfx86 = env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)";
    const local = env["LOCALAPPDATA"] ?? "";
    return [
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pfx86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pfx86, "Google", "Chrome", "Application", "chrome.exe"),
      ...(local ? [path.join(local, "Google", "Chrome", "Application", "chrome.exe")] : []),
    ];
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
    ];
  }
  // linux
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

/** First browser executable that exists, or undefined. Pure-ish (fs shim). */
export function detectBrowser(fs: CaptureFs, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return browserCandidates(platform, env).find((p) => fs.exists(p));
}

/** Args to launch a headless browser with a CDP endpoint. Pure for tests. */
export function browserLaunchArgs(debugPort: number): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--mute-audio",
    "--window-size=1280,800",
    `--remote-debugging-port=${debugPort}`,
    // A blank page to start; we navigate the target we create via CDP.
    "about:blank",
  ];
}

/**
 * Capture screenshots + console for every web target that passed its probe.
 * Launches one headless browser and reuses it across targets. Never throws.
 */
export async function captureWebTargets(targets: CaptureTarget[], opts: CaptureOptions = {}): Promise<CaptureResult[]> {
  if (targets.length === 0) return [];
  const fsMod = require("fs") as typeof import("fs");
  const browserPath = detectBrowser({ exists: (p) => fsMod.existsSync(p) });
  if (!browserPath) {
    return targets.map((t) => ({
      label: t.label,
      url: t.url,
      status: "skipped",
      consoleLines: [],
      detail: "No Chrome/Edge/Chromium browser found on this machine — screenshot capture skipped.",
    }));
  }

  const debugPort = 9223;
  const { spawn } = require("child_process") as typeof import("child_process");
  const child = spawn(browserPath, browserLaunchArgs(debugPort), { windowsHide: true });
  const kill = () => {
    try {
      if (process.platform === "win32" && child.pid) {
        require("child_process").exec(`taskkill /pid ${child.pid} /T /F`, () => undefined);
      } else if (child.pid) {
        process.kill(child.pid, "SIGTERM");
      }
    } catch {
      // already dead
    }
  };
  const onAbort = () => kill();
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    await waitForDevTools(debugPort, opts.timeoutMs ?? 15000);
    const results: CaptureResult[] = [];
    for (const target of targets) {
      if (opts.signal?.aborted) {
        results.push({ label: target.label, url: target.url, status: "skipped", consoleLines: [], detail: "Cancelled by user." });
        continue;
      }
      results.push(await captureOne(debugPort, target, opts));
    }
    return results;
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
    kill();
  }
}

/** Poll the CDP HTTP endpoint until the browser is ready to accept targets. */
async function waitForDevTools(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch {
      // not up yet
    }
    await sleep(300);
  }
  throw new Error("Browser DevTools endpoint did not come up in time.");
}

/** Capture a single page in its own CDP target/tab. */
async function captureOne(port: number, target: CaptureTarget, opts: CaptureOptions): Promise<CaptureResult> {
  const settleMs = opts.settleMs ?? 1200;
  const fsMod = require("fs") as typeof import("fs");
  const consoleLines: string[] = [];

  // Create a fresh target (tab) pointing at the URL.
  const create = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(target.url)}`, { method: "PUT" });
  if (!create.ok) {
    return { label: target.label, url: target.url, status: "failed", consoleLines, detail: `Could not open a tab (HTTP ${create.status}).` };
  }
  const tab: any = await create.json();
  const wsUrl: string | undefined = tab?.webSocketDebuggerUrl;
  if (!wsUrl) {
    return { label: target.label, url: target.url, status: "failed", consoleLines, detail: "Browser returned no DevTools WebSocket URL." };
  }

  const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
  let msgId = 0;
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  const send = (method: string, params: any = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const close = async () => {
    try {
      for (const p of pending.values()) p.reject(new Error("closing"));
      pending.clear();
      ws.removeAllListeners();
      ws.terminate();
      await fetch(`http://127.0.0.1:${port}/json/close/${tab.id}`).catch(() => undefined);
    } catch {
      // best-effort
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      ws.on("open", () => resolve());
      ws.on("error", (e) => reject(e));
    });

    ws.on("message", (data) => {
      let msg: any;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"));
        else p.resolve(msg.result);
        return;
      }
      // Console + error events.
      if (msg.method === "Runtime.consoleAPICalled") {
        const level = msg.params?.type ?? "log";
        const text = (msg.params?.args ?? []).map((a: any) => a?.value ?? a?.description ?? "").join(" ");
        if (level === "error" || level === "warning") consoleLines.push(`[console.${level}] ${text}`);
      } else if (msg.method === "Runtime.exceptionThrown") {
        const d = msg.params?.exceptionDetails;
        const text = d?.exception?.description ?? d?.text ?? "unknown exception";
        if (d?.exception?.description?.includes("favicon")) return;
        consoleLines.push(`[pageerror] ${String(text).split("\n")[0]}`);
      }
    });

    await send("Runtime.enable");
    await send("Page.enable");
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });

    // Navigate (the tab was opened at the URL already, but navigate to be
    // deterministic and to get a load event for this session).
    await send("Page.navigate", { url: target.url });
    await sleep(settleMs);

    const shot = await send("Page.captureScreenshot", { format: "png" });
    const png: string | undefined = shot?.data;
    if (!png) {
      return { label: target.label, url: target.url, status: "failed", consoleLines, detail: "Browser returned an empty screenshot." };
    }

    fsMod.mkdirSync(target.artifactDir, { recursive: true });
    const screenshotPath = path.join(target.artifactDir, "screenshot.png");
    fsMod.writeFileSync(screenshotPath, Buffer.from(png, "base64"));
    if (consoleLines.length > 0) {
      fsMod.writeFileSync(path.join(target.artifactDir, "console.log"), consoleLines.join("\n"), "utf8");
    }
    const errs = consoleLines.filter((l) => l.startsWith("[pageerror]") || l.startsWith("[console.error]")).length;
    return {
      label: target.label,
      url: target.url,
      status: "captured",
      screenshotPath,
      consoleLines,
      detail: errs > 0 ? `Captured (⚠ ${errs} console error(s))` : "Captured",
    };
  } catch (e: any) {
    return { label: target.label, url: target.url, status: "failed", consoleLines, detail: `Capture failed: ${e?.message ?? e}` };
  } finally {
    await close();
  }
}

/** Render capture results as report lines. Pure for tests. */
export function formatCaptureReport(results: CaptureResult[]): string[] {
  if (results.length === 0) return [];
  const lines = ["### Visual verification (screenshots)"];
  for (const r of results) {
    if (r.status === "captured") {
      lines.push(`- 📸 ${r.label} — \`${r.screenshotPath}\` (${r.detail})`);
    } else if (r.status === "skipped") {
      lines.push(`- ⏭️ ${r.label} — ${r.detail}`);
    } else {
      lines.push(`- ❌ ${r.label} — ${r.detail}`);
    }
    for (const cl of r.consoleLines.slice(0, 5)) {
      lines.push(`  - ${cl}`);
    }
    if (r.consoleLines.length > 5) {
      lines.push(`  - … and ${r.consoleLines.length - 5} more console line(s)`);
    }
  }
  return lines;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
