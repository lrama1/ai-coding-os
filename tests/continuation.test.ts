import { strict as assert } from "assert";
import {
  CONTINUE_INSTRUCTION,
  isTruncated,
  mergeContinuation,
  normalizeFinishReason,
} from "../src/llm/continuation";

describe("normalizeFinishReason", () => {
  it("recognises a normal stop across providers", () => {
    assert.equal(normalizeFinishReason("stop"), "stop");
    assert.equal(normalizeFinishReason("end_turn"), "stop");
    assert.equal(normalizeFinishReason("stop_sequence"), "stop");
  });

  it("recognises an output-limit stop across providers", () => {
    assert.equal(normalizeFinishReason("length"), "length");
    assert.equal(normalizeFinishReason("max_tokens"), "length");
    assert.equal(normalizeFinishReason("max_output_tokens"), "length");
  });

  it("recognises a tool-call stop across providers", () => {
    assert.equal(normalizeFinishReason("tool_calls"), "tool_calls");
    assert.equal(normalizeFinishReason("tool_use"), "tool_calls");
  });

  it("is case insensitive", () => {
    assert.equal(normalizeFinishReason("LENGTH"), "length");
  });

  it("returns unknown rather than guessing when the field is absent", () => {
    assert.equal(normalizeFinishReason(undefined), "unknown");
    assert.equal(normalizeFinishReason(null), "unknown");
    assert.equal(normalizeFinishReason(42), "unknown");
    assert.equal(normalizeFinishReason("something_new"), "unknown");
  });
});

describe("isTruncated", () => {
  it("treats only the output limit as truncation", () => {
    assert.equal(isTruncated("length"), true);
    assert.equal(isTruncated("stop"), false);
    assert.equal(isTruncated("tool_calls"), false);
    assert.equal(isTruncated("content_filter"), false);
    // An unrecognised reason must not trigger a continuation; re-prompting a
    // complete answer costs tokens and risks duplicated content.
    assert.equal(isTruncated("unknown"), false);
  });
});

describe("mergeContinuation", () => {
  it("concatenates when the continuation does not repeat anything", () => {
    assert.equal(mergeContinuation("const a = 1;\n", "const b = 2;\n"), "const a = 1;\nconst b = 2;\n");
  });

  it("joins a mid-line split without inserting anything", () => {
    assert.equal(mergeContinuation("export function calc", "ulateTotal() {}"), "export function calculateTotal() {}");
  });

  it("drops a repeated tail longer than the noise threshold", () => {
    const soFar = "line one\nline two\nthe quick brown fox jumps over\n";
    const next = "the quick brown fox jumps over\nline four\n";
    assert.equal(mergeContinuation(soFar, next), "line one\nline two\nthe quick brown fox jumps over\nline four\n");
  });

  it("ignores a coincidental short overlap", () => {
    // A single newline in common must not be treated as repetition.
    assert.equal(mergeContinuation("a\n", "\nb"), "a\n\nb");
  });

  it("prefers the longest repeated tail", () => {
    const soFar = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    const next = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAtail";
    assert.equal(mergeContinuation(soFar, next), "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAtail");
  });

  it("returns the accumulated text when the continuation is empty", () => {
    assert.equal(mergeContinuation("partial", ""), "partial");
  });

  it("returns the continuation when nothing came before", () => {
    assert.equal(mergeContinuation("", "first"), "first");
  });

  it("preserves an interrupted SEARCH/REPLACE block", () => {
    const soFar = "FILE: src/a.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>";
    const next = ">>> REPLACE\n";
    assert.equal(
      mergeContinuation(soFar, next),
      "FILE: src/a.ts\n<<<<<<< SEARCH\nconst x = 1;\n=======\nconst x = 2;\n>>>>>>> REPLACE\n"
    );
  });
});

describe("CONTINUE_INSTRUCTION", () => {
  it("forbids the behaviours that corrupt a resumed edit stream", () => {
    assert.ok(CONTINUE_INSTRUCTION.includes("Do not repeat"));
    assert.ok(CONTINUE_INSTRUCTION.includes("Do not start over"));
    assert.ok(CONTINUE_INSTRUCTION.includes("resume mid-line"));
  });
});
