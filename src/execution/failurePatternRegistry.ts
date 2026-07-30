/**
 * Process-wide access to the failure-pattern store.
 *
 * The store is consulted from deep inside the healing loop and the scaffold
 * agent — neither of which is constructed where the extension context (and
 * therefore the storage path) lives. A module-level registry initialized at
 * activation, with an in-memory fallback before/without initialization,
 * keeps every consumer one import away and keeps unit tests hermetic.
 */

import * as fs from "fs";
import * as path from "path";
import { FailurePatternStore } from "./failurePatterns";

let store: FailurePatternStore | undefined;

/** Initialize with durable storage. Called once from extension activation. */
export function initFailurePatternStore(storageDir: string): FailurePatternStore {
  const file = path.join(storageDir, "failure-patterns.json");
  store = new FailurePatternStore({
    read: () => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return undefined;
      }
    },
    write: (content: string) => {
      try {
        fs.mkdirSync(storageDir, { recursive: true });
        fs.writeFileSync(file, content, "utf8");
      } catch {
        // A read-only disk must not break runs; the store degrades to memory.
      }
    },
  });
  return store;
}

/** The active store; memory-only (seeds included) when never initialized. */
export function getFailurePatternStore(): FailurePatternStore {
  if (!store) store = new FailurePatternStore();
  return store;
}

/** Test hook. */
export function resetFailurePatternStore(): void {
  store = undefined;
}
