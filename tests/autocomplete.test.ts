import { strict as assert } from "assert";
import {
  AUTOCOMPLETE_LIMITS,
  buildCompletionPrompt,
  extractCompletion,
  shouldSkipCompletion,
  truncateAroundCursor,
} from "../src/autocomplete/completionPrompt";

describe("buildCompletionPrompt", () => {
  it("places a <CURSOR> marker between prefix and suffix", () => {
    const { user } = buildCompletionPrompt({
      filePath: "src/foo.ts",
      languageId: "typescript",
      prefix: "const x = ",
      suffix: ";\nconsole.log(x);",
    });
    assert.ok(user.includes("const x = <CURSOR>;\nconsole.log(x);"));
    assert.ok(user.includes("```typescript"));
    assert.ok(user.includes("src/foo.ts"));
  });

  it("system prompt demands code-only output", () => {
    const { system } = buildCompletionPrompt({
      filePath: "a.py",
      languageId: "python",
      prefix: "x = ",
      suffix: "",
    });
    assert.ok(system.includes("ONLY"));
    assert.ok(system.includes("<CURSOR>"));
  });
});

describe("shouldSkipCompletion", () => {
  it("skips when the line has only whitespace before the cursor", () => {
    assert.equal(shouldSkipCompletion("function f() {\n    ", "code"), true);
  });

  it("skips inside an identifier", () => {
    assert.equal(shouldSkipCompletion("const myVar", "iable = 1;"), true);
  });

  it("allows completion after a token boundary", () => {
    assert.equal(shouldSkipCompletion("const x = await ", "\nfoo();"), false);
  });
});

describe("extractCompletion", () => {
  const prefix = "const total = ";

  it("returns plain code verbatim", () => {
    assert.equal(extractCompletion("items.reduce(sum)", prefix), "items.reduce(sum)");
  });

  it("strips a markdown fence wrapper", () => {
    const raw = "```typescript\nitems.reduce(sum)\n```";
    assert.equal(extractCompletion(raw, prefix), "items.reduce(sum)");
  });

  it("strips a leading fence without a closer", () => {
    const raw = "```typescript\nitems.reduce(sum)";
    assert.equal(extractCompletion(raw, prefix), "items.reduce(sum)");
  });

  it("drops everything after an echoed <CURSOR> marker", () => {
    const raw = "items.reduce(sum)<CURSOR>;\nconsole.log(total);";
    assert.equal(extractCompletion(raw, prefix), "items.reduce(sum)");
  });

  it("removes an echoed copy of the current line", () => {
    const raw = "const total = items.reduce(sum);";
    assert.equal(extractCompletion(raw, prefix), "items.reduce(sum);");
  });

  it("returns empty for blank or whitespace responses", () => {
    assert.equal(extractCompletion("   \n  ", prefix), "");
    assert.equal(extractCompletion("", prefix), "");
  });

  it("truncates rambling responses at the last full line", () => {
    const longLine = "x".repeat(AUTOCOMPLETE_LIMITS.MAX_COMPLETION_CHARS);
    const raw = "first();\nsecond();\n" + longLine;
    const out = extractCompletion(raw, prefix);
    assert.equal(out, "first();\nsecond();");
  });
});

describe("truncateAroundCursor", () => {
  it("keeps the tail of a long prefix and the head of a long suffix", () => {
    const prefix = Array.from({ length: 200 }, (_, i) => `line${i}`).join("\n");
    const suffix = Array.from({ length: 100 }, (_, i) => `s${i}`).join("\n");
    const { prefix: p, suffix: s } = truncateAroundCursor(prefix, suffix);
    assert.equal(p.split("\n").length, AUTOCOMPLETE_LIMITS.PREFIX_LINES);
    assert.ok(p.endsWith("line199"));
    assert.equal(s.split("\n").length, AUTOCOMPLETE_LIMITS.SUFFIX_LINES);
    assert.ok(s.startsWith("s0"));
  });

  it("caps extremely long single lines", () => {
    const huge = "y".repeat(AUTOCOMPLETE_LIMITS.MAX_PREFIX_CHARS + 500);
    const { prefix } = truncateAroundCursor(huge, "");
    assert.equal(prefix.length, AUTOCOMPLETE_LIMITS.MAX_PREFIX_CHARS);
  });
});
