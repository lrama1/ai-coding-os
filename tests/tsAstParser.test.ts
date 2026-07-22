import { strict as assert } from "assert";
import { TsAstParser } from "../src/ast/tsAstParser";

describe("TsAstParser", () => {
  const parser = new TsAstParser();

  it("parses a simple TS file into an AST tree", () => {
    const src = `
export function add(a: number, b: number): number {
  return a + b;
}

export class Calculator {
  multiply(x: number, y: number): number {
    return x * y;
  }
}
`;
    const ast = parser.parse("test.ts", src);
    assert.equal(ast.kind, "SourceFile");
    const kinds = collectKinds(ast);
    assert.ok(kinds.includes("FunctionDeclaration"), `expected FunctionDeclaration in ${kinds.join(",")}`);
    assert.ok(kinds.includes("ClassDeclaration"), `expected ClassDeclaration in ${kinds.join(",")}`);
  });

  it("extracts function and class names", () => {
    const src = `
export function greet(name: string): string { return name; }
export class Foo { bar(): void {} }
`;
    const ast = parser.parse("test.ts", src);
    const names = collectNames(ast);
    assert.ok(names.includes("greet"));
    assert.ok(names.includes("Foo"));
  });

  it("returns a File node for non-TS files", () => {
    const ast = parser.parse("README.md", "# hello\nworld");
    assert.equal(ast.kind, "File");
  });
});

function collectKinds(node: import("../src/shared/types").ASTNode): string[] {
  const out: string[] = [node.kind];
  for (const c of node.children ?? []) out.push(...collectKinds(c));
  return out;
}

function collectNames(node: import("../src/shared/types").ASTNode): string[] {
  const out: string[] = [];
  if (node.name) out.push(node.name);
  for (const c of node.children ?? []) out.push(...collectNames(c));
  return out;
}
