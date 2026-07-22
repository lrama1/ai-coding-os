import * as vscode from "vscode";

/**
 * PermissionStore — remembers "Allow all" decisions per command category.
 *
 * When the user clicks "Allow all" on a permission prompt, the store
 * remembers that decision and auto-approves all subsequent commands
 * in the same category for the rest of the session.
 *
 * Categories are derived from the command string:
 *   - "npm install" → category "npm"
 *   - "npm test" → category "npm"
 *   - "python -m pytest" → category "python"
 *   - "go test" → category "go"
 *   - "cargo test" → category "cargo"
 *   - "npm run build" → category "npm"
 *
 * This matches the Copilot/Claude Code pattern: the user grants
 * permission once per tool category, not once per invocation.
 */
export class PermissionStore implements vscode.Disposable {
  private approvedCategories = new Set<string>();
  private readonly emitter = new vscode.EventEmitter<string>();
  readonly onPermissionGranted = this.emitter.event;

  /** Check if a command is already approved. */
  isApproved(command: string, args: string[]): boolean {
    const category = this.getCategory(command, args);
    return this.approvedCategories.has(category);
  }

  /** Grant permission for a command category. */
  grant(command: string, args: string[]): void {
    const category = this.getCategory(command, args);
    this.approvedCategories.add(category);
    this.emitter.fire(category);
  }

  /** Get the category for a command (used for grouping similar permissions). */
  getCategory(command: string, _args: string[]): string {
    // The base command is the category (e.g. "npm", "python", "go", "cargo")
    // This means "npm install" and "npm test" share the same category,
    // which matches the user's mental model of "allow npm commands".
    return command;
  }

  /** Clear all approved permissions (e.g. on workspace change). */
  clear(): void {
    this.approvedCategories.clear();
  }

  /** List all approved categories. */
  listApproved(): string[] {
    return Array.from(this.approvedCategories);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}
