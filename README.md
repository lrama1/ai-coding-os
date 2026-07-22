# AI Coding OS

A VS Code extension that provides multi-agent AI coding assistance with:

- Full-workspace indexing for supported source and configuration files (AST, symbols, call graph, TF-IDF embeddings)
- Per-project context selection
- Public role catalog (Auto / Team Lead, Architect, Software Engineer, Debugger, QA Engineer, Code Reviewer)
- Dynamic scoped workers for frontend, backend, data, infrastructure, and integration tasks
- Default safe local runtime verification for generated projects
- Approval-aware continuation, runtime remediation, and bounded alternative-solution recovery
- Live Flow Graph with scoped worker status, errors, and developer next steps
- Per-agent LLM selection (Copilot, OpenAI, Anthropic, OpenRouter)
- Environment variable API key detection
- Guardrails + diff approval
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
`inline`, `verifier`, `reviewer`) remain internal and persisted for backward
compatibility.

## Workflow and approval

Auto / Team Lead plans an internal task graph, executes independent scoped
workers in parallel, and presents proposed edits in a centered VS Code approval
dialog. The Conversation panel shows the plan, changed files, and developer
next steps; the Flow Graph shows worker status, dependencies, scopes, errors,
and node-level output details.

After approval, the extension resumes with post-approval verification against
the files actually written to disk. If runtime verification fails, a scoped
Software Engineer remediation worker proposes a focused fix for another
approval cycle. Workers also receive up to the configured number of
alternative-solution attempts for recoverable failures.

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
`aiCodingOS.runtimeVerification.installDependencies`.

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

## Typical workflow

1. Open a project folder and wait for indexing to finish.
2. Use **Auto / Team Lead** for a feature, bug, or generated project request.
3. Review worker status in the Flow Graph and concise guidance in the
  Conversation panel.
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
| `AI Coding OS: Open Task Graph` | Review task graph details and proposed changes |
| `AI Coding OS: Open Flow Graph` | Open the live worker execution graph |
| `AI Coding OS: Open Settings` | Configure verification, retries, and guardrails |
| `AI Coding OS: Re-index Workspace` | Force a full re-index |
| `AI Coding OS: Scan Environment for API Keys` | Detect API keys in env vars |
| `AI Coding OS: Semantic Search…` | Search indexed code semantically |
| `AI Coding OS: Explain Subsystem…` | Explain a subsystem using the Explorer worker |
| `AI Coding OS: Trace Symbol…` | Find a symbol definition and references |
| `AI Coding OS: List Available Models` | List models available from configured providers |
| `AI Coding OS: Show Active LLM Provider` | Show the provider selected from available keys/settings |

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
- `aiCodingOS.guardrails.requireApproval` — require modal approval before writes
- `aiCodingOS.agents.parallelExecution` — allow independent scoped workers to run concurrently
- `aiCodingOS.agents.maxRecoveryAttempts` — alternative-solution retries after a worker failure
- `aiCodingOS.runtimeVerification.enabled` — run safe local verification checks
- `aiCodingOS.runtimeVerification.installDependencies` — install missing dependencies before checks
- `aiCodingOS.audit.log` — write audit entries
