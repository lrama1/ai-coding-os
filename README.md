# AI Coding OS

A VS Code extension that provides multi-agent AI coding assistance with:

- Full-workspace indexing for supported source and configuration files (AST, symbols, call graph, TF-IDF embeddings)
- Per-project context selection
- Public role catalog (Auto / Team Lead, Architect, Software Engineer, Debugger, QA Engineer, Code Reviewer)
- Dynamic scoped workers for frontend, backend, data, infrastructure, and integration tasks
- Default safe local runtime verification for generated projects
- Per-agent LLM selection (Copilot, OpenAI, Anthropic, OpenRouter)
- Environment variable API key detection
- Guardrails + diff approval
- Run cancellation — a prominent Cancel button in the prompt panel and the
  Flow Graph stops the active run: in-flight LLM requests are aborted at the
  provider, running commands are terminated (including child processes), and
  no further task graph nodes, retries, or healing rounds start
- Smoke-run verification — after build and tests pass, each detected app
  entrypoint (dev server or API) is briefly started, probed over HTTP, and
  terminated, catching startup crashes that compile-time checks miss
- Failure-pattern memory — healing outcomes are persisted across sessions;
  known failure classes (package-manager mismatches, workspace protocol
  misuse, missing @types…) are fed back into scaffold planning and repair
  prompts so the same mistake is avoided instead of re-healed
- Per-node timeouts — every task graph worker has its own deadline
  (`aiCodingOS.agents.nodeTimeoutMs`); a wedged worker fails alone instead
  of stalling the run, and its siblings keep working
- Retry from a failed node — click a failed or skipped node in the Flow
  Graph and choose “Retry from here”: only that node and its downstream
  subtree re-run, while completed nodes keep their results (and their
  outputs are replayed into the retried workers' prompts)
- Run-state persistence — a run paused for approval, retryable graphs,
  Flow Graph history, and the generator's repair context all survive a
  window reload (including the extension-host restart caused by opening a
  freshly generated project); a restored approval is re-offered with
  “Approve & Resume”
- Persistent chat sessions — conversations are stored across restarts and
  reopened automatically, with a History picker for earlier ones and
  “+ New Chat” to start fresh; multi-turn context therefore survives a
  reload, so follow-ups like “I'm still getting that error” still work
- New-project setup form — instead of small quick-input prompts, a panel in
  the editor shows the request, the folder name, the location, the exact
  path that will be created, warnings if that folder already has files,
  selectors for the choices your request left open (data store, auth), and
  a box for extra requirements. Everything is folded into the request before
  planning, so a new project is one screen rather than a sequence of prompts
- Follow-up questions — agents can ask a clarifying question when the answer
  would change the code they write. Questions appear as cards in the panel
  (stacked, so parallel workers can ask at once), the asking node turns
  purple in the Flow Graph, its timeout is paused while it waits, and
  “Let the agent decide” is always available. Budgeted by
  `aiCodingOS.agents.maxQuestionsPerRun` and never able to stall a run — an
  unanswered question resolves to the agent's stated default, reported as
  an assumption. The Debugger uses this when a failure has two materially
  different correct fixes (e.g. the code is wrong versus the test expectation
  is wrong), so it never silently “fixes” a test to match broken behaviour
- Call-graph-aware agents — a `find_usages` tool backed by the indexed
  call graph shows workers every caller of a function before they change
  its signature or behaviour, instead of grepping and hoping
- Intent routing — Auto-role prompts are classified (question / debug /
  edit / new project) before routing: questions get a direct read-only
  answer instead of a task graph and verifier, pasted errors go straight
  to the Debugger, and only genuinely new projects enter the scaffold flow
- Audit logging

## Status

The extension includes indexing, context selection, role-based orchestration,
dynamic worker instances, diff approval, verification, and execution flows.

## Roles and internal workers

The prompt selector exposes six stable roles. Auto / Team Lead builds an
internal worker graph. For a full-stack request it can create separate
Frontend and Backend Software Engineer instances, establish a shared contract,
run them in parallel with non-overlapping write scopes, then run integration,
QA, review, and verification phases.

Existing worker IDs (`refactor`, `scaffold`, `test`, `navigation`, `style`,
`inline`, `verifier`) remain internal and persisted for backward compatibility.

## Runtime verification

After generated changes are approved, the Verifier runs safe local checks by
default. Commands request permission unless the user has chosen **Allow all**
for that command category during the current extension session. Supported
stacks include:

- Node.js / TypeScript / JavaScript: installs missing dependencies, then runs
  available `build` or `typecheck` scripts (or `node --check` for plain Node
  entrypoints), followed by tests.
- Python: installs `requirements.txt` dependencies when needed, compiles the
  project with `python -m compileall`, then runs tests.
- Go and Rust: run their native test commands, which compile and execute test
  binaries.

Long-lived servers and browser UIs are not started automatically because they
require app-specific ports, readiness checks, and cleanup. Configure runtime
verification in Settings with `aiCodingOS.runtimeVerification.enabled` and
`aiCodingOS.runtimeVerification.installDependencies`. Every approved command
is terminated after `aiCodingOS.runtimeVerification.commandTimeoutMs` (two
minutes by default), and JavaScript/TypeScript projects without a configured
test runner are reported as skipped instead of entering self-healing.

## Build

```bash
npm install
npm run compile        # tsc + webview bundle
npm run watch         # watch both
npm run typecheck     # type-check only
npm run test:unit     # run unit tests
```

Press <kbd>F5</kbd> in VS Code to launch an Extension Development Host with
the extension loaded.

## Package as a VSIX

Inspect the files that will be included using the pinned local packager:

```bash
npm run package:dry-run
```

Create the installable VSIX package:

```bash
npm run package
```

The `package` script runs the extension prepublish build before creating the
archive.

This writes a file such as `ai-coding-os-0.1.0.vsix` to the repository root.
Test it locally with either the VS Code command palette (**Extensions: Install
from VSIX...**) or the command line:

```bash
code --install-extension .\ai-coding-os-0.1.0.vsix
```

The generated `.vsix` file is ignored by Git.

## Typical workflow

1. Open a project folder and wait for indexing to finish.
2. Use **Auto / Team Lead** for a feature, bug, or generated project request.
3. Review worker status in the Flow Graph and concise guidance in the
  Conversation panel. Every executed prompt opens a Flow Graph, including
  direct questions and single-agent fixes. Use the **Flow Graph** link in a
  conversation header to reopen that prompt's retained graph.
4. Review the proposed files, then approve or reject them in the centered
  VS Code confirmation dialog.
5. After approval, review post-approval runtime verification and any
  remediation proposal before running the documented project commands.

## Commands

| Command | Description |
|---|---|
| `AI Coding OS: Open Prompt Panel` | Main prompt UI |
| `AI Coding OS: Open Context Picker` | Manage context profiles |
| `AI Coding OS: Open Agent Config` | Configure internal worker models and behavior |
| `AI Coding OS: Open Key Management` | Manage API keys |
| `AI Coding OS: Open Task Graph` | Task graph view (stub) |
| `AI Coding OS: Re-index Workspace` | Force a full re-index |
| `AI Coding OS: Scan Environment for API Keys` | Detect API keys in env vars |

## Layout

```
.ai-coding/
  indexes/<project>/
    ast/
    symbols.sqlite
    graph.sqlite
    embeddings/
    metadata.json
  agents/<id>.json
  context-profiles.json
  audit.log
```

## Configuration

See `package.json` `contributes.configuration` for all settings. Key ones:

- `aiCodingOS.indexing.excludeGlobs` — glob patterns to skip
- `aiCodingOS.indexing.embeddingsBackend` — `local-tfidf` (default) or `none`
- `aiCodingOS.copilot.enabled` — use Copilot via VS Code LM API
- `aiCodingOS.envKey.autoDetect` — prefer a detected API-key provider over Copilot
- `aiCodingOS.guardrails.maxFilesPerChange` — guardrail limit
- `aiCodingOS.agents.parallelExecution` — allow independent scoped workers to run concurrently
- `aiCodingOS.agents.maxRecoveryAttempts` — alternative-solution retries after a worker failure
- `aiCodingOS.runtimeVerification.enabled` — run safe local verification checks
- `aiCodingOS.audit.log` — write audit entries
