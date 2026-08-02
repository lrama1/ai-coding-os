import { strict as assert } from "assert";
import * as path from "path";
import {
  SmokeFs,
  SmokeTarget,
  detectSmokeTargets,
  formatSmokeReport,
  inferJsPort,
  orderTargetsByDependency,
  targetRole,
  artifactDirName,
  urlFromOutput,
} from "../src/execution/smokeRun";

/** In-memory file tree for detection tests. Paths are joined with path.join. */
function fakeFs(files: Record<string, string>): SmokeFs {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const all = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return {
    exists: (p) => all.has(norm(p)),
    readFile: (p) => all.get(norm(p)),
    listDirs: (p) => {
      const prefix = `${norm(p)}/`;
      const dirs = new Set<string>();
      for (const key of all.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const slash = rest.indexOf("/");
        if (slash > 0) dirs.add(path.join(p, rest.slice(0, slash)));
      }
      return [...dirs];
    },
  };
}

describe("detectSmokeTargets", () => {
  it("finds a vite dev server and infers the default port", () => {
    const fs = fakeFs({
      "/proj/package.json": JSON.stringify({ name: "web", scripts: { dev: "vite" }, devDependencies: { vite: "^5" } }),
    });
    const targets = detectSmokeTargets("/proj", fs);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].probeUrl, "http://127.0.0.1:5173/");
    assert.deepEqual(targets[0].args, ["run", "dev"]);
  });

  it("finds an express server via dependencies and reads the port from the entry file", () => {
    const fs = fakeFs({
      "/proj/server/package.json": JSON.stringify({
        name: "api",
        scripts: { start: "node src/index.js" },
        dependencies: { express: "^4" },
      }),
      "/proj/server/src/index.js": "const app = express();\napp.listen(4000, () => {});",
    });
    const targets = detectSmokeTargets("/proj", fs);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].probeUrl, "http://127.0.0.1:4000/");
  });

  it("skips libraries and one-shot scripts", () => {
    const fs = fakeFs({
      "/proj/package.json": JSON.stringify({ name: "lib", scripts: { start: "node build.js" } }),
    });
    assert.deepEqual(detectSmokeTargets("/proj", fs), []);
  });

  it("skips workspace roots that fan out to members", () => {
    const fs = fakeFs({
      "/proj/package.json": JSON.stringify({ name: "root", workspaces: ["client"], scripts: { dev: "npm run dev --workspaces" } }),
      "/proj/client/package.json": JSON.stringify({ name: "client", scripts: { dev: "vite" }, devDependencies: { vite: "^5" } }),
    });
    const targets = detectSmokeTargets("/proj", fs);
    assert.equal(targets.length, 1);
    assert.match(targets[0].label, /client/);
  });

  it("detects a FastAPI backend with a fixed probe port", () => {
    const fs = fakeFs({
      "/proj/server/requirements.txt": "fastapi\nuvicorn[standard]",
      "/proj/server/main.py": "from fastapi import FastAPI\napp = FastAPI()",
    });
    const targets = detectSmokeTargets("/proj", fs);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].command, "python");
    assert.ok(targets[0].args.join(" ").includes("uvicorn main:app"));
    assert.equal(targets[0].probeUrl, "http://127.0.0.1:8123/");
  });

  it("uses the pnpm binary for pnpm workspaces members", () => {
    const fs = fakeFs({
      "/proj/pnpm-workspace.yaml": "packages:\n  - 'client'",
      "/proj/client/package.json": JSON.stringify({ name: "client", scripts: { dev: "vite" }, devDependencies: { vite: "^5" } }),
    });
    const targets = detectSmokeTargets("/proj", fs);
    assert.equal(targets.length, 1);
    assert.equal(targets[0].command, "pnpm");
  });
});

describe("inferJsPort", () => {
  it("prefers an explicit --port flag", () => {
    assert.equal(inferJsPort("/p", "vite --port 3001", {}, fakeFs({})), 3001);
  });
  it("reads PORT env fallback patterns from the entry file", () => {
    const fs = fakeFs({ "/p/src/index.ts": "const port = process.env.PORT || 8080;\napp.listen(port);" });
    assert.equal(inferJsPort("/p", "node src/index.js", {}, fs), 8080);
  });
  it("reads a vite.config port", () => {
    const fs = fakeFs({ "/p/vite.config.ts": "export default { server: { port: 3333 } }" });
    assert.equal(inferJsPort("/p", "vite", {}, fs), 3333);
  });
  it("returns undefined when nothing is knowable", () => {
    assert.equal(inferJsPort("/p", "node server.mjs", {}, fakeFs({})), undefined);
  });
});

describe("urlFromOutput", () => {
  it("extracts the announced localhost URL", () => {
    assert.equal(urlFromOutput("  ➜  Local:   http://localhost:5174/"), "http://localhost:5174/");
  });
  it("rewrites 0.0.0.0 to loopback", () => {
    assert.equal(urlFromOutput("Listening on http://0.0.0.0:8000"), "http://127.0.0.1:8000");
  });
  it("strips trailing punctuation", () => {
    assert.equal(urlFromOutput("(http://127.0.0.1:3000)."), "http://127.0.0.1:3000");
  });
  it("returns undefined for output with no URL", () => {
    assert.equal(urlFromOutput("compiled successfully"), undefined);
  });
});

describe("formatSmokeReport", () => {
  it("shows failure output for failed checks and one-line detail for passes", () => {
    const lines = formatSmokeReport({
      status: "failed",
      summary: "1 of 2 app(s) failed the smoke test: api (start)",
      checks: [
        { label: "web (dev)", cwd: "/p/client", command: "pnpm run dev", status: "passed", detail: "HTTP 200 from http://127.0.0.1:5173/" },
        { label: "api (start)", cwd: "/p/server", command: "npm run start", status: "failed", detail: "Process exited (code 1) before serving.\nError: FOO is not defined" },
      ],
    });
    const text = lines.join("\n");
    assert.match(text, /PASS: web/);
    assert.match(text, /FAIL: api/);
    assert.match(text, /FOO is not defined/);
  });

  it("shows role, probe URL and artifact dir when present", () => {
    const lines = formatSmokeReport({
      status: "passed",
      summary: "1 app(s) started and responded.",
      artifactDir: "/p/.ai-coding/verification/2026-08-01T10-00-00",
      checks: [
        {
          label: "api (uvicorn)",
          cwd: "/p/server",
          command: "python -m uvicorn main:app --port 8123",
          status: "passed",
          detail: "HTTP 200 from http://127.0.0.1:8123/",
          role: "server",
          probeUrl: "http://127.0.0.1:8123/",
          artifactDir: "/p/.ai-coding/verification/2026-08-01T10-00-00/00-api",
        },
      ],
    });
    const text = lines.join("\n");
    assert.match(text, /Artifacts: `\/p\/.ai-coding\/verification/);
    assert.match(text, /\[server\] api \(uvicorn\)/);
    assert.match(text, /probed http:\/\/127\.0\.0\.1:8123\//);
    assert.match(text, /evidence: `.*00-api`/);
  });
});

describe("targetRole", () => {
  const t = (label: string, command: string, args: string[] = []): SmokeTarget => ({ cwd: "/p", command, args, label });
  it("classifies backends as servers", () => {
    assert.equal(targetRole(t("api (uvicorn)", "python", ["-m", "uvicorn", "main:app"])), "server");
    assert.equal(targetRole(t("Api (dotnet run)", "dotnet", ["run"])), "server");
    assert.equal(targetRole(t("web (spring-boot:run)", "mvn", ["spring-boot:run"])), "server");
    assert.equal(targetRole(t("api (start)", "node", ["src/index.js"])), "server");
  });
  it("classifies dev servers as clients", () => {
    assert.equal(targetRole(t("client (vite)", "pnpm", ["run", "dev"])), "client");
    assert.equal(targetRole(t("web (next)", "npm", ["run", "dev"])), "client");
    assert.equal(targetRole(t("site (astro)", "npm", ["run", "preview"])), "client");
  });
  it("returns unknown when nothing matches", () => {
    assert.equal(targetRole(t("tool", "node", ["build.js"])), "unknown");
  });
});

describe("orderTargetsByDependency", () => {
  const t = (label: string, command: string, args: string[] = []): SmokeTarget => ({ cwd: "/p", command, args, label });
  it("boots servers before clients", () => {
    const client = t("web (vite)", "npm", ["run", "dev"]);
    const server = t("api (uvicorn)", "python", ["-m", "uvicorn", "main:app"]);
    const ordered = orderTargetsByDependency([client, server]);
    assert.equal(ordered[0].label, "api (uvicorn)");
    assert.equal(ordered[1].label, "web (vite)");
  });
  it("preserves detection order within a role", () => {
    const a = t("a (vite)", "npm", ["run", "dev"]);
    const b = t("b (vite)", "npm", ["run", "dev"]);
    const s = t("s (uvicorn)", "python", ["-m", "uvicorn", "main:app"]);
    const ordered = orderTargetsByDependency([a, b, s]);
    assert.deepEqual(ordered.map((x) => x.label), ["s (uvicorn)", "a (vite)", "b (vite)"]);
  });
});

describe("artifactDirName", () => {
  it("slugifies the label and prefixes a zero-padded index", () => {
    assert.equal(artifactDirName(0, "api (uvicorn)"), "00-api");
    assert.equal(artifactDirName(3, "My Web App (dev)"), "03-my-web-app");
  });
  it("falls back to 'app' for an empty slug", () => {
    assert.equal(artifactDirName(1, "(dev)"), "01-app");
  });
});
