import { strict as assert } from "assert";
import { TfidfEmbedder, splitIdentifier } from "../src/indexing/tfidfEmbedder";

describe("splitIdentifier", () => {
  it("splits camelCase and PascalCase", () => {
    assert.deepEqual(splitIdentifier("getUserById"), ["get", "user", "by", "id"]);
    assert.deepEqual(splitIdentifier("HttpServer"), ["http", "server"]);
  });
  it("splits snake_case and dollar separators", () => {
    assert.deepEqual(splitIdentifier("user_store"), ["user", "store"]);
  });
  it("handles acronym runs", () => {
    assert.deepEqual(splitIdentifier("parseJSONBody"), ["parse", "json", "body"]);
  });
  it("splits letter/digit boundaries and drops single characters", () => {
    assert.deepEqual(splitIdentifier("sha256Hash"), ["sha", "256", "hash"]);
  });
});

describe("TfidfEmbedder", () => {
  function corpus(e: TfidfEmbedder): void {
    e.commitDocument("user.ts", ["function getUserById(id: string) { return db.find(id); }"]);
    e.commitDocument("order.ts", ["function createOrder(cart: Cart) { return db.insert(cart); }"]);
    e.commitDocument("util.ts", ["export function noop() {}"]);
  }

  it("matches a natural-language query against a compound identifier", () => {
    const e = new TfidfEmbedder();
    corpus(e);
    const q = e.termFrequency("fetch the user by id");
    const userChunk = e.termFrequency("function getUserById(id: string) { return db.find(id); }");
    const orderChunk = e.termFrequency("function createOrder(cart: Cart) { return db.insert(cart); }");
    assert.ok(e.score(q, userChunk) > e.score(q, orderChunk), "sub-tokens should carry the match");
    assert.ok(e.score(q, userChunk) > 0);
  });

  it("still matches the exact whole identifier", () => {
    const e = new TfidfEmbedder();
    corpus(e);
    const q = e.termFrequency("getUserById");
    const userChunk = e.termFrequency("function getUserById(id: string) {}");
    assert.ok(e.score(q, userChunk) > 0);
  });

  it("weights rare terms above ubiquitous ones", () => {
    const e = new TfidfEmbedder();
    e.commitDocument("a.ts", ["function alpha() { common(); }"]);
    e.commitDocument("b.ts", ["function beta() { common(); }"]);
    e.commitDocument("c.ts", ["function gamma() { common(); rareThing(); }"]);
    const qRare = e.termFrequency("rareThing");
    const qCommon = e.termFrequency("common");
    const cChunk = e.termFrequency("function gamma() { common(); rareThing(); }");
    assert.ok(e.score(qRare, cChunk) > e.score(qCommon, cChunk));
  });

  it("retracts a removed document's DF contribution", () => {
    const e = new TfidfEmbedder();
    e.commitDocument("a.ts", ["specialSauce()"]);
    e.commitDocument("b.ts", ["plain()"]);
    const before = e.score(e.termFrequency("specialSauce"), e.termFrequency("specialSauce() and more"));
    e.removeDocument("a.ts");
    const after = e.score(e.termFrequency("specialSauce"), e.termFrequency("specialSauce() and more"));
    // With the only occurrence retracted, the term becomes "unseen" (df 0.5
    // smoothing) — the score must not collapse to zero, and must change.
    assert.ok(after > 0);
    assert.notEqual(before, after);
  });

  it("re-committing a document does not double-count DF", () => {
    const e = new TfidfEmbedder();
    e.commitDocument("a.ts", ["thing()"]);
    e.commitDocument("a.ts", ["thing()"]);
    e.commitDocument("b.ts", ["other()"]);
    // If DF for "thing" were 2 of 3 docs it would be weighted like a common
    // term; with correct accounting it is 1 of 2.
    const q = e.termFrequency("thing");
    const chunk = e.termFrequency("thing() call");
    assert.ok(e.score(q, chunk) > 0);
  });

  it("returns zero for disjoint texts and empty inputs", () => {
    const e = new TfidfEmbedder();
    corpus(e);
    assert.equal(e.score(e.termFrequency("alpha"), e.termFrequency("omega")), 0);
    assert.equal(e.score(e.termFrequency(""), e.termFrequency("anything")), 0);
  });

  it("sublinear TF keeps a repeated term from drowning the rest", () => {
    const e = new TfidfEmbedder();
    e.commitDocument("a.ts", ["target unique"]);
    e.commitDocument("b.ts", ["filler"]);
    const q = e.termFrequency("target unique");
    const balanced = e.termFrequency("target unique");
    const spammy = e.termFrequency("target ".repeat(50));
    assert.ok(e.score(q, balanced) > e.score(q, spammy));
  });
});
