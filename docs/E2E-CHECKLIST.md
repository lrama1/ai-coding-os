# Manual E2E Checklist — GapClose2 features

Unit tests cover the logic; these are the process/UI seams they cannot reach.
Run in the Extension Development Host (F5). Each scenario lists the exact
steps and the pass criteria. Check items off as you go.

## Setup

- [ ] `npm run compile` is clean and F5 launches the dev host
- [ ] A model provider is configured (Copilot or an API key)
- [ ] Open the AI Coding OS sidebar + keep the Output panel ("AI Coding OS") visible

---

## 1. Cancellation

### 1a. Cancel during planning (LLM in flight)
1. Prompt (Auto role): `Create a new full-stack notes app with React and Express, from scratch`
2. Pick a target folder; while "Calling <provider>…" progress is showing, press **■ Cancel Run** in the prompt panel.

- [ ] Progress stops within ~2s (the HTTP request is aborted, not awaited)
- [ ] Result shows "Run cancelled by user." — styled as a result, not an error
- [ ] Flow Graph node(s) show `skipped` with "Cancelled by user."
- [ ] No project-offer modal appears afterwards

### 1b. Cancel during a long command (install/build)
1. Re-run the same prompt, approve command permissions, and wait until `npm install`/build is running (watch progress).
2. Press **■ Cancel Run** on the **Flow Graph** panel this time.

- [ ] The command stops; open Task Manager → no orphaned `node.exe`/`npm` children remain (this validates `taskkill /T /F`)
- [ ] No healing rounds or verifier work start after the cancel
- [ ] The Cancel button disappears once no node is pending/running

### 1c. Cancel while paused for approval
1. Run an edit prompt against an existing project that produces diffs; when the approval modal appears, press Esc (leave it pending), then Cancel the run.

- [ ] Approving afterwards does NOT resume verification (continuation was cleared)

## 2. Per-node timeout
1. Set `aiCodingOS.agents.nodeTimeoutMs` to `15000` (15s).
2. Run a multi-node prompt (Auto): `Add input validation to every API route and matching tests` on a medium project.

- [ ] Any node exceeding 15s fails with "Timed out after 15s (aiCodingOS.agents.nodeTimeoutMs)…"
- [ ] Sibling nodes keep running (run is NOT cancelled)
- [ ] Dependents of the timed-out node show `skipped`
- [ ] Restore the setting to `600000` afterwards

## 3. Retry from failed node
1. With the timed-out (or otherwise failed) node from #2: click the failed node in the Flow Graph.
2. The inspector shows a green **↻ Retry from here** button (only when no run is active).
3. Click it.

- [ ] Only the failed node + its downstream subtree re-run (watch statuses; completed nodes stay `done`)
- [ ] Retried workers see upstream results (check their output references prior work)
- [ ] Progress appears in the Output log with `[retry:…]` prefixes
- [ ] If the retry produces diffs, a toast points to the panel for approval

## 4. Run-state persistence across reload
### 4a. Paused approval survives
1. Run a prompt that ends with diffs awaiting approval. Press Esc on the modal (leave it pending).
2. Run **Developer: Reload Window**.

- [ ] After reload, a notification offers "Approve & Resume" / "Discard"
- [ ] "Approve & Resume" applies the diffs and runs verification (watch the Output log)
- [ ] The Flow Graph still shows the run's graph; in-flight nodes are marked failed with "Interrupted: … reloaded"

### 4b. The empty-window restart
1. Close all folders (empty window), run a new-project generation to completion, and choose **Open Here (reloads this window)** in the project-ready modal.

- [ ] After the restart, the Output log contains the pre-reload tail (log survival)
- [ ] The Flow Graph history is still available for the finished run
- [ ] Retry state: if the run had a failed node, "Retry from here" still works

### 4c. Staleness
- [ ] (Optional) Set the clock forward >24h or edit `savedAt` in `<globalStorage>/run-state.json` — the state is discarded on next activation, not restored

## 5. Smoke run
1. Generate a project with a dev server (e.g. `Create a new React + Vite todo app, from scratch`), approve everything, let verification finish.

- [ ] The verifier report has a "### Smoke run" section
- [ ] The app was started and probed (check "HTTP <status> from http://127.0.0.1:<port>/")
- [ ] After the run: no leftover dev-server process, no browser window was opened
2. Break the app's startup (e.g. add `throw new Error("boom")` at the top of the server entry), and ask the QA Engineer role to verify.

- [ ] Smoke section reports FAIL with the crash output tail
- [ ] The failure is a finding, not a crashed run

## 6. Failure-pattern memory
1. Check `<globalStorage>/aiCodingOS…/failure-patterns.json` exists after first activation (7 seeded patterns).
2. Generate a project that hits a known pattern (e.g. a pnpm workspace) and watch the repair prompt in the log.

- [ ] When a build failure matches a trigger, the repair prompt contains "## Known failure patterns"
- [ ] After a successful heal, the store's hit counts / learned entries update

## 7. Intent routing (Auto role)
| Prompt | Expected route |
|---|---|
| `How does the indexing pipeline work?` | Direct read-only answer — NO task graph, no verifier |
| `Clicking save throws TypeError: cannot read properties of undefined` | Debugger agent |
| `Create a brand-new CLI tool from scratch that converts CSV to JSON` | Folder picker → scaffold flow |
| `Rename the fetchUser helper to loadUser everywhere` | Architect pipeline (edit) |

- [ ] Each routes as expected (check "Intent: … (heuristic/llm)" in the audit log)
- [ ] The question answer arrives noticeably faster than a pipeline run
- [ ] With `aiCodingOS.agents.intentRouting: false`, everything goes through the old routing

## 8. find_usages tool
1. On an indexed workspace, prompt: `Change the signature of <some function with callers> to also accept an options object`
2. Watch the tool calls in progress/audit log.

- [ ] The agent calls `find_usages` before editing (look for `find_usages: <name>` in progress)
- [ ] The resulting diffs update the callers, not just the definition

## 9. Git-status signal
1. Modify 2–3 files in a workspace (don't commit). Prompt: `Continue where I left off — finish the refactor`

- [ ] The agent's context includes "Uncommitted changes (the user's current working set)" (visible in the log at context assembly, or evident from the files the agent chose)

---

## Sign-off

| Area | Pass | Notes |
|---|---|---|
| Cancellation (1a–1c) | ☐ | |
| Node timeout (2) | ☐ | |
| Retry from node (3) | ☐ | |
| Persistence (4a–4c) | ☐ | |
| Smoke run (5) | ☐ | |
| Failure patterns (6) | ☐ | |
| Intent routing (7) | ☐ | |
| find_usages (8) | ☐ | |
| Git signal (9) | ☐ | |

File issues for any failure with: the scenario number, the audit-log tail, and (for process leaks) the Task Manager evidence.
