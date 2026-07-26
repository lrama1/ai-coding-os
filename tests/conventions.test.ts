import { strict as assert } from "assert";
import * as path from "path";
import {
  CONVENTION_FILENAMES,
  ConventionsFile,
  formatConventions,
  loadConventions,
} from "../src/orchestration/conventions";

const ROOT = path.join("/repo");

/** Backing store keyed by path relative to ROOT. */
function sourceOf(files: Record<string, string>) {
  return {
    readFile: async (absPath: string) => {
      const rel = path.relative(ROOT, absPath).split(path.sep).join("/");
      return files[rel];
    },
  };
}

/** A source whose reads always blow up. */
const explodingSource = {
  readFile: async () => {
    throw new Error("EACCES");
  },
};

describe("loadConventions", () => {
  it("returns nothing when the repo ships no convention file", async () => {
    const loaded = await loadConventions(ROOT, sourceOf({}));
    assert.equal(loaded.text, "");
    assert.deepEqual(loaded.files, []);
  });

  it("reads AGENTS.md", async () => {
    const loaded = await loadConventions(ROOT, sourceOf({ "AGENTS.md": "Use tabs." }));
    assert.equal(loaded.files.length, 1);
    assert.equal(loaded.files[0].path, "AGENTS.md");
    assert.ok(loaded.text.includes("Use tabs."));
    assert.ok(loaded.text.includes("## Project conventions"));
  });

  it("reads each supported filename", async () => {
    for (const name of CONVENTION_FILENAMES) {
      const loaded = await loadConventions(ROOT, sourceOf({ [name]: "house rule" }));
      assert.equal(loaded.files.length, 1, `${name} was not picked up`);
      assert.equal(loaded.files[0].path, name);
    }
  });

  it("looks for files under the given root", async () => {
    const seen: string[] = [];
    await loadConventions(ROOT, {
      readFile: async (p) => {
        seen.push(p);
        return undefined;
      },
    });
    assert.ok(seen.every((p) => p.startsWith(ROOT)));
    assert.equal(seen.length, CONVENTION_FILENAMES.length);
  });

  it("combines several convention files", async () => {
    const loaded = await loadConventions(
      ROOT,
      sourceOf({ "AGENTS.md": "rule one", ".cursorrules": "rule two" })
    );
    assert.equal(loaded.files.length, 2);
    assert.ok(loaded.text.includes("rule one"));
    assert.ok(loaded.text.includes("rule two"));
  });

  it("keeps AGENTS.md first regardless of which others exist", async () => {
    const loaded = await loadConventions(
      ROOT,
      sourceOf({ ".windsurfrules": "last", "AGENTS.md": "first" })
    );
    assert.equal(loaded.files[0].path, "AGENTS.md");
  });

  it("does not repeat a file that is a copy of another", async () => {
    // Repos commonly symlink or duplicate CLAUDE.md from AGENTS.md.
    const body = "Use pnpm, never npm.";
    const loaded = await loadConventions(
      ROOT,
      sourceOf({ "AGENTS.md": body, "CLAUDE.md": `${body}\n` })
    );
    assert.equal(loaded.files.length, 1);
    assert.equal(loaded.files[0].path, "AGENTS.md");
  });

  it("ignores a blank convention file", async () => {
    const loaded = await loadConventions(ROOT, sourceOf({ "AGENTS.md": "   \n\n  " }));
    assert.equal(loaded.text, "");
  });

  it("shortens a file that overruns the budget", async () => {
    const big = "TOP" + "x".repeat(40000) + "BOTTOM";
    const loaded = await loadConventions(ROOT, sourceOf({ "AGENTS.md": big }), { maxTokens: 1000 });
    assert.equal(loaded.files.length, 1);
    assert.equal(loaded.files[0].truncated, true);
    assert.ok(loaded.files[0].content.startsWith("TOP"));
    assert.ok(loaded.files[0].content.endsWith("BOTTOM"));
    assert.ok(loaded.text.includes("(shortened to fit)"));
  });

  it("drops a later file once the budget is spent", async () => {
    const loaded = await loadConventions(
      ROOT,
      sourceOf({ "AGENTS.md": "a".repeat(8000), ".cursorrules": "SECOND" }),
      { maxTokens: 2000 }
    );
    assert.equal(loaded.files.length, 1);
    assert.ok(!loaded.text.includes("SECOND"));
  });

  it("sends nothing when the budget is zero", async () => {
    const loaded = await loadConventions(ROOT, sourceOf({ "AGENTS.md": "rules" }), { maxTokens: 0 });
    assert.equal(loaded.text, "");
  });

  it("sends nothing when there is no root", async () => {
    const loaded = await loadConventions("", sourceOf({ "AGENTS.md": "rules" }));
    assert.equal(loaded.text, "");
  });

  it("survives an unreadable file", async () => {
    const loaded = await loadConventions(ROOT, explodingSource);
    assert.equal(loaded.text, "");
  });

  it("tells the model the conventions cannot change the response format", async () => {
    // A convention file saying "always reply with whole files" would break
    // the edit-block contract, so the framing has to rank below it.
    const loaded = await loadConventions(ROOT, sourceOf({ "AGENTS.md": "rules" }));
    assert.ok(/format required above/i.test(loaded.text));
    assert.ok(/not a task|do not act on it/i.test(loaded.text));
  });
});

describe("formatConventions", () => {
  const file = (over: Partial<ConventionsFile> = {}): ConventionsFile => ({
    path: "AGENTS.md",
    content: "body",
    truncated: false,
    ...over,
  });

  it("returns nothing for no files", () => {
    assert.equal(formatConventions([]), "");
  });

  it("heads each file with its path", () => {
    const out = formatConventions([file(), file({ path: ".cursorrules" })]);
    assert.ok(out.includes("### AGENTS.md"));
    assert.ok(out.includes("### .cursorrules"));
  });

  it("marks only the shortened files", () => {
    const out = formatConventions([file(), file({ path: ".cursorrules", truncated: true })]);
    assert.ok(out.includes("### AGENTS.md\n"));
    assert.ok(!out.includes("### AGENTS.md (shortened"));
    assert.ok(out.includes("### .cursorrules (shortened to fit)"));
  });
});
