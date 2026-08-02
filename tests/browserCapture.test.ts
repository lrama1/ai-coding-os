import { strict as assert } from "assert";
import {
  CaptureFs,
  CaptureResult,
  browserCandidates,
  browserLaunchArgs,
  detectBrowser,
  formatCaptureReport,
} from "../src/execution/browserCapture";

function fsWith(...paths: string[]): CaptureFs {
  const set = new Set(paths.map((p) => p.replace(/\//g, "\\")));
  return { exists: (p) => set.has(p.replace(/\//g, "\\")) };
}

describe("browserCandidates", () => {
  it("prefers Edge then Chrome on Windows", () => {
    const c = browserCandidates("win32", { PROGRAMFILES: "C:\\Program Files" } as any);
    assert.ok(c[0].includes("Edge"));
    assert.ok(c.some((p) => p.includes("chrome.exe")));
  });
  it("uses .app bundles on macOS", () => {
    const c = browserCandidates("darwin", {} as any);
    assert.ok(c[0].includes("Google Chrome.app"));
  });
  it("uses /usr/bin paths on Linux", () => {
    const c = browserCandidates("linux", {} as any);
    assert.ok(c.some((p) => p === "/usr/bin/google-chrome"));
  });
});

describe("detectBrowser", () => {
  it("returns the first candidate that exists", () => {
    const fs = fsWith("C:/Program Files/Google/Chrome/Application/chrome.exe");
    const found = detectBrowser(fs, "win32", { PROGRAMFILES: "C:\\Program Files" } as any);
    assert.ok(found?.endsWith("chrome.exe"));
  });
  it("returns undefined when no browser is installed", () => {
    const found = detectBrowser(fsWith(), "win32", { PROGRAMFILES: "C:\\Program Files" } as any);
    assert.equal(found, undefined);
  });
});

describe("browserLaunchArgs", () => {
  it("enables headless CDP on the given port", () => {
    const args = browserLaunchArgs(9223);
    assert.ok(args.includes("--headless=new"));
    assert.ok(args.includes("--remote-debugging-port=9223"));
    assert.ok(args.includes("about:blank"));
  });
});

describe("formatCaptureReport", () => {
  it("renders captured, skipped and failed entries", () => {
    const results: CaptureResult[] = [
      { label: "web", url: "http://127.0.0.1:5173/", status: "captured", screenshotPath: "/v/00-web/screenshot.png", consoleLines: [], detail: "Captured" },
      { label: "admin", url: "http://127.0.0.1:5174/", status: "captured", screenshotPath: "/v/01-admin/screenshot.png", consoleLines: ["[console.error] boom"], detail: "Captured (⚠ 1 console error(s))" },
      { label: "api", url: "http://127.0.0.1:8123/", status: "skipped", consoleLines: [], detail: "No browser found" },
    ];
    const text = formatCaptureReport(results).join("\n");
    assert.match(text, /📸 web/);
    assert.match(text, /screenshot\.png/);
    assert.match(text, /\[console\.error\] boom/);
    assert.match(text, /⏭️ api — No browser found/);
  });
  it("returns no lines for empty input", () => {
    assert.deepEqual(formatCaptureReport([]), []);
  });
});
