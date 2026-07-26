import { strict as assert } from "assert";
import { GeneratedFileInfo, buildSetupSteps, formatStepsMarkdown } from "../src/orchestration/nextSteps";

const flat = (steps: ReturnType<typeof buildSetupSteps>) => JSON.stringify(steps);

describe("buildSetupSteps", () => {
  it("answers the venv question for a Python backend — the exact gap reported", () => {
    const files: GeneratedFileInfo[] = [
      { path: "backend/requirements.txt", content: "fastapi\nuvicorn\nopenai\n" },
      { path: "backend/main.py", content: "from fastapi import FastAPI\napp = FastAPI()\n" },
    ];
    const steps = buildSetupSteps(files);
    const py = steps.find((s) => /virtual environment/i.test(s.text));
    assert.ok(py, "must state the venv recommendation in plain words");
    assert.equal(py!.cwd, "backend");
    assert.deepEqual(py!.commands?.[0], "python -m venv .venv");
    assert.ok(py!.commands!.some((c) => c.includes("pip install -r requirements.txt")));
    assert.ok(py!.commands!.some((c) => c.startsWith("uvicorn main:app")), flat(steps));
  });

  it("detects flask and plain-python entry points", () => {
    const flask = buildSetupSteps([
      { path: "api/requirements.txt", content: "flask\n" },
      { path: "api/app.py", content: "from flask import Flask\napp = Flask(__name__)\n" },
    ]);
    assert.ok(flask[0].commands!.some((c) => c.startsWith("flask --app app run")));

    const plain = buildSetupSteps([
      { path: "tool/requirements.txt", content: "requests\n" },
      { path: "tool/main.py", content: "print('hi')\n" },
    ]);
    assert.ok(plain[0].commands!.some((c) => c === "python main.py"));
  });

  it("covers a pyproject-only package without duplicating a requirements dir", () => {
    const steps = buildSetupSteps([
      { path: "svc/pyproject.toml", content: "[project]\nname='svc'" },
      { path: "svc/requirements.txt", content: "fastapi\n" },
    ]);
    assert.equal(steps.filter((s) => s.cwd === "svc").length, 1);
  });

  it("uses one root install for an npm/pnpm workspace", () => {
    const steps = buildSetupSteps([
      {
        path: "package.json",
        content: JSON.stringify({ workspaces: ["client", "server"], scripts: { dev: "npm run dev -ws" } }),
      },
      { path: "client/package.json", content: JSON.stringify({ name: "client", scripts: { dev: "vite" } }) },
    ]);
    const roots = steps.filter((s) => s.cwd === ".");
    assert.equal(roots.length, 1);
    assert.deepEqual(roots[0].commands, ["npm install", "npm run dev"]);
    // The member must NOT get its own install step — one install covers all.
    assert.ok(!steps.some((s) => s.cwd === "client"));
  });

  it("uses pnpm when the workspace declares it", () => {
    const steps = buildSetupSteps([
      { path: "pnpm-workspace.yaml", content: "packages:\n  - 'packages/*'\n" },
      { path: "package.json", content: JSON.stringify({ scripts: { dev: "pnpm -r dev" } }) },
    ]);
    assert.ok(steps[0].commands![0].startsWith("pnpm install"), flat(steps));
  });

  it("gives non-workspace members their own start steps", () => {
    const steps = buildSetupSteps([
      { path: "package.json", content: JSON.stringify({ name: "root" }) },
      { path: "client/package.json", content: JSON.stringify({ name: "web", scripts: { dev: "vite" } }) },
    ]);
    const client = steps.find((s) => s.cwd === "client");
    assert.ok(client);
    assert.deepEqual(client!.commands, ["npm install", "npm run dev"]);
  });

  it("surfaces .env keys that need values, flagging API keys", () => {
    const steps = buildSetupSteps([
      { path: "backend/.env.example", content: "OPENAI_API_KEY=\nPORT=8000\n# comment\n" },
    ]);
    const env = steps.find((s) => /\.env/.test(s.text));
    assert.ok(env);
    assert.ok(env!.text.includes("`OPENAI_API_KEY`"));
    assert.ok(/API keys are not generated/i.test(env!.text));
  });

  it("returns nothing for files that imply no setup", () => {
    assert.deepEqual(buildSetupSteps([{ path: "README.md", content: "# hi" }]), []);
  });
});

describe("formatStepsMarkdown", () => {
  it("renders commands as a fenced block with a cd when needed", () => {
    const [md] = formatStepsMarkdown([
      { text: "Start the backend:", cwd: "backend", commands: ["pip install -r requirements.txt"] },
    ]);
    assert.ok(md.includes("```sh"));
    assert.ok(md.includes("cd backend"));
    assert.ok(md.includes("pip install -r requirements.txt"));
  });

  it("omits the fence and cd for prose-only steps and root commands", () => {
    const [prose, root] = formatStepsMarkdown([
      { text: "Just read the README." },
      { text: "Install:", cwd: ".", commands: ["npm install"] },
    ]);
    assert.ok(!prose.includes("```"));
    assert.ok(!root.includes("cd "));
  });
});
