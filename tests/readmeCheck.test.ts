import { strict as assert } from "assert";
import { ReadmeFs, checkProjectReadme, formatReadmeReport } from "../src/execution/readmeCheck";

function fsWith(files: Record<string, string>): ReadmeFs {
  const norm = (p: string) => p.replace(/\\/g, "/");
  const all = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]));
  return {
    exists: (p) => all.has(norm(p)),
    readFile: (p) => all.get(norm(p)),
  };
}

const GOOD_README = [
  "# My App",
  "",
  "## Overview",
  "A full-stack quiz app with a React client and Express API. ".repeat(6),
  "",
  "## Installation",
  "Requires Node 20. Run `npm install` in client/ and server/.",
  "",
  "## Running Locally",
  "`npm run dev` in server/ (port 8123) and client/ (port 5173).",
  "",
  "## Deployment",
  "Deploy the client to AWS S3 + CloudFront and the API to Azure App Service.",
].join("\n");

describe("checkProjectReadme", () => {
  it("passes a complete README", () => {
    const r = checkProjectReadme("/p", fsWith({ "/p/README.md": GOOD_README }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.problems, []);
    assert.match(r.summary, /✅/);
  });

  it("fails when the README is missing", () => {
    const r = checkProjectReadme("/p", fsWith({}));
    assert.equal(r.ok, false);
    assert.match(r.summary, /missing at project root/);
  });

  it("flags a too-short README", () => {
    const r = checkProjectReadme("/p", fsWith({ "/p/README.md": "# App\nhi" }));
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /too short/i.test(p)));
  });

  it("flags each missing required section", () => {
    const noDeploy = GOOD_README.replace(/## Deployment[\s\S]*$/, "");
    const r = checkProjectReadme("/p", fsWith({ "/p/README.md": noDeploy }));
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /Deployment/i.test(p)));
  });

  it("requires both AWS and Azure to be named", () => {
    const awsOnly = GOOD_README.replace(/and the API to Azure App Service\./, "only.");
    const r = checkProjectReadme("/p", fsWith({ "/p/README.md": awsOnly }));
    assert.equal(r.ok, false);
    assert.ok(r.problems.some((p) => /Azure/.test(p)));
  });
});

describe("formatReadmeReport", () => {
  it("renders the summary and problems", () => {
    const r = checkProjectReadme("/p", fsWith({}));
    const text = formatReadmeReport(r).join("\n");
    assert.match(text, /### Documentation \(README\)/);
    assert.match(text, /missing at project root/);
  });
});
