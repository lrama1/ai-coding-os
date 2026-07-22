import { strict as assert } from "assert";
import { minimatch } from "../src/util/glob";

describe("minimatch", () => {
  it("matches ** wildcards", () => {
    assert.ok(minimatch("foo/bar/baz.ts", "**/node_modules/**") === false);
    assert.ok(minimatch("node_modules/foo/bar.ts", "**/node_modules/**"));
    assert.ok(minimatch("foo/node_modules/bar.ts", "**/node_modules/**"));
  });

  it("matches simple globs", () => {
    assert.ok(minimatch("foo.ts", "*.ts"));
    assert.ok(minimatch("foo.ts", "*"));
    assert.ok(!minimatch("foo.js", "*.ts"));
  });

  it("matches directory prefixes", () => {
    assert.ok(minimatch("out/extension.js", "out/**"));
    assert.ok(!minimatch("src/extension.ts", "out/**"));
  });
});
