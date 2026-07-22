import { ASTNode } from "../shared/types";

/**
 * TsAstParser — parses TS/JS files via ts-morph and produces a
 * simplified ASTNode tree for indexing.
 *
 * For non-TS files, returns a minimal File node with raw text.
 */
export class TsAstParser {
  private project: import("ts-morph").Project | undefined;

  private getProject(): import("ts-morph").Project {
    if (!this.project) {
      const { Project } = require("ts-morph");
      this.project = new Project({ useInMemoryFileSystem: true });
    }
    return this.project!;
  }

  parse(filePath: string, src: string): ASTNode {
    const ext = filePath.toLowerCase();
    if (!(ext.endsWith(".ts") || ext.endsWith(".tsx") || ext.endsWith(".js") || ext.endsWith(".jsx") || ext.endsWith(".mjs") || ext.endsWith(".cjs"))) {
      return {
        kind: "File",
        name: filePath,
        filePath,
        line: 1,
        endLine: src.split(/\r?\n/).length,
        text: src.slice(0, 2000),
        children: [],
      };
    }
    try {
      const project = this.getProject();
      const sf = project.createSourceFile(filePath, src, { overwrite: true });
      const node = this.convert(sf, filePath);
      project.removeSourceFile(sf);
      return node;
    } catch (e) {
      return {
        kind: "File",
        name: filePath,
        filePath,
        line: 1,
        endLine: src.split(/\r?\n/).length,
        text: src.slice(0, 2000),
        children: [],
      };
    }
  }

  private convert(node: import("ts-morph").Node, filePath: string): ASTNode {
    const kind = node.getKindName();
    const line = node.getStartLineNumber() ?? 1;
    const endLine = node.getEndLineNumber() ?? line;
    const out: ASTNode = {
      kind: this.normalizeKind(kind),
      filePath,
      line,
      endLine,
      children: [],
    };

    // Name extraction
    const anyNode = node as any;
    try {
      if (typeof anyNode.getName === "function") {
        out.name = anyNode.getName();
      } else if (typeof anyNode.getSymbol === "function") {
        const sym = anyNode.getSymbol();
        if (sym) out.name = sym.getName();
      }
    } catch {
      // ignore
    }

    // Exported flag
    try {
      const mods = (anyNode.getModifiers?.() ?? []) as Array<{ getText: () => string }>;
      out.exported = mods.some((m) => m.getText() === "export");
    } catch {
      // ignore
    }

    // CallExpression callee name
    if (out.kind === "CallExpression") {
      try {
        const expr = anyNode.getExpression?.();
        if (expr && typeof expr.getText === "function") {
          out.name = expr.getText();
        }
      } catch {
        // ignore
      }
    }

    // ImportDeclaration target
    if (out.kind === "ImportDeclaration") {
      try {
        const mod = anyNode.getModuleSpecifier?.();
        if (mod && typeof mod.getText === "function") {
          out.name = mod.getText().replace(/['"`]/g, "");
        }
      } catch {
        // ignore
      }
    }

    // Text (truncated)
    try {
      out.text = node.getText().slice(0, 4000);
    } catch {
      // ignore
    }

    // Children
    for (const child of node.forEachChildAsArray()) {
      const c = this.convert(child, filePath);
      out.children!.push(c);
    }
    return out;
  }

  private normalizeKind(tsKind: string): string {
    switch (tsKind) {
      case "FunctionDeclaration":
      case "MethodDeclaration":
      case "ClassDeclaration":
      case "InterfaceDeclaration":
      case "TypeAliasDeclaration":
      case "VariableDeclaration":
      case "ImportDeclaration":
      case "CallExpression":
      case "ExportDeclaration":
        return tsKind.replace("Declaration", "Declaration");
      default:
        return tsKind;
    }
  }
}
