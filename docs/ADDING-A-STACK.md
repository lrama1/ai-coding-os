# Adding a language stack

Everything stack-specific lives behind `LanguageAdapter`
(`src/execution/types.ts`). Adding a language is **one new adapter file plus
one line** in `BUILT_IN_ADAPTERS` (`src/execution/stackRegistry.ts`).

Before the registry existed, a new stack meant editing six files in four
directories — which is how verification twice ended up silently
TypeScript-only for features that were supposed to be language-agnostic.
If you find yourself adding `if (language === "...")` anywhere outside an
adapter, that logic belongs on the adapter instead.

## Support tiers

Declare `tier` honestly — it is a user-facing promise.

| Tier | Means | Requires |
|---|---|---|
| `verified` | Pre-approval shadow typecheck **and** AST/symbol/call-graph indexing | An in-memory typechecker (no disk, no install) **and** an AST parser |
| `executed` | Real build/test/smoke verification and healing loops, but no pre-approval typecheck and no call graph (grep + semantic search only) | A build command and a test runner |

Today only TypeScript is `verified` (ts-morph gives both). Python, Go, Rust,
.NET and Java are `executed`. Assume `executed` unless you are genuinely
adding both of the above; claiming `verified` without them silently degrades
output quality in a way users cannot see.

### Shipped stacks

| Stack | Detected by | Build gate | Tests | Smoke run |
|---|---|---|---|---|
| TypeScript/JS | `package.json` | pm build/typecheck | vitest/jest/node:test | vite/next/express etc. |
| Python | `requirements.txt`, `pyproject.toml` | `compileall` | pytest | uvicorn/flask |
| Go | `go.mod` | `go build` + `go vet` | `go test -json` | — |
| Rust | `Cargo.toml` | `cargo check` | `cargo test` | — |
| .NET | `*.sln`, `*.csproj`/`*.fsproj`/`*.vbproj` | `dotnet build` | `dotnet test` (TRX) | `Microsoft.NET.Sdk.Web` projects |
| Java/Kotlin | `pom.xml`, `build.gradle(.kts)` | `test-compile` / `classes testClasses` | `mvn`/`gradle test` (JUnit XML) | Spring Boot apps |

## Checklist

Write `src/execution/<lang>Adapter.ts` implementing `LanguageAdapter`:

**Required**

- [ ] `language` — stable id, e.g. `"java"`
- [ ] `detectEnvironment(cwd)` — confidence 0–1. Return `1.0` for a definitive
      manifest (`pom.xml`), a low score like `0.3` for weaker signals (loose
      source files). Ties go to the earlier adapter in `BUILT_IN_ADAPTERS`.
- [ ] `buildTestCommand(opts)` — prefer a **structured** reporter (JUnit XML,
      JSON). Text parsing is a last resort and a reliable source of "0 passed,
      0 failed" bugs.
- [ ] `parseExecutionResult(...)` — fill `passedTests`/`failedTests` from the
      runner's own tally when it prints one. A word-count heuristic misreads
      runners that use different symbols, and a real failure reported as
      `status: "error"` with `failedTests: 0` makes the verifier deliberately
      skip healing.

**Declarative capabilities**

- [ ] `tier` — see above
- [ ] `projectMarkers` — files that mark a project root (`["pom.xml", "build.gradle"]`).
      An entry may be an extension glob (`"*.csproj"`) when the file is named
      after the project rather than having a fixed name. Glob markers need a
      directory listing to evaluate, which `hasProjectMarker` takes as an
      optional 4th argument — hosts that cannot list a directory simply do not
      detect those roots.
- [ ] `indexableExtensions` — source extensions, lowercase with the dot
- [ ] `excludedDirNames` — build/vendor dirs never worth walking (`["target"]`)

**Verification**

- [ ] `buildRuntimeCommands(ctx)` — deterministic compile/typecheck commands.
      **Never** return anything long-lived (dev servers, watchers): the
      verifier waits for these to exit. Use `ctx.fs` (not `node:fs`) where you
      can, so the logic stays unit-testable, and honour
      `ctx.installDependencies`.
- [ ] `hasRunnableTests(cwd, fs)` — return `false` when there is no runner, so
      the result is `skipped` rather than a failure that starts the healing
      loop. Generated workspace roots routinely carry only metadata.
- [ ] `installCommand(cwd, fs)` — how dependencies are installed/restored.
      Build repair calls this when a failure turns out to be environmental
      (nothing was ever installed). Without it that path would run the
      JavaScript install in your project.

**Diagnostics**

- [ ] `diagnosticRules()` — regex rules mapping compiler output to
      diagnostics. Notes:
  - Rules from **all** adapters are pooled and applied in one pass, because a
    monorepo build interleaves languages in a single output stream.
  - `priority` (lower first) matters: anchor specific shapes (`*.java:[12,34]`)
    below generic ones (`error: ...`). Rust sits at 60 precisely because
    `error: <text>` would otherwise swallow other stacks' lines.
  - **Make your rule decline output that is not yours.** Several toolchains
    share the shape `file(line,col): error CODE: message` — tsc and MSBuild
    are byte-identical in form. The tsc rule therefore requires either a
    `TS`-prefixed code or a JS/TS file extension, and the .NET rule requires
    a `CS`/`FS`/`MSB`/`NETSDK`/`NU` code. Without that, whichever rule has the
    lower priority claims the other's diagnostics and hands them to the wrong
    repair advice. This was a real bug caught by a mixed-output test.
  - Multi-line formats hold state in a closure (cargo prints the message
    before the location; Python tracebacks the reverse). Implement `reset()`
    so unrelated intervening output discards half-built state.
  - Set `joinsIndentedContinuations: true` only if your compiler wraps a
    *message* onto indented lines (tsc). Compilers that indent a *code frame*
    must leave it off, or the frame gets swallowed as message text.
- [ ] `missingDependencyPatterns()` — each capturing the specifier in group 1.
      These are filtered out of repair prompts: a freshly scaffolded project
      reports every import as missing until dependencies install, and feeding
      those to an agent sends it rewriting correct imports.
- [ ] `normalizeDependencyName(spec)` — only if the default (scoped-package /
      first-path-segment) reduction is wrong for you. Python maps
      `pkg.mod` → `pkg`; Go keeps domain-qualified paths whole.

**Register and test**

- [ ] Add the adapter to `BUILT_IN_ADAPTERS` in `stackRegistry.ts`
- [ ] Add cases to `tests/stackRegistry.test.ts` (the built-in loops assert
      every adapter declares markers, extensions, and build commands)
- [ ] `npx tsc --noEmit && npx mocha`

## What the registry then does for you, free

- Project-root detection (`findProjectRoots`, `hasProjectMarker`)
- Test-root resolution across workspace members
- Indexing (which files, which directories to skip)
- Build-output parsing and the build-repair loop
- Missing-dependency filtering
- Target-project resolution from pasted error paths (`targetResolver.ts`)

## Still stack-aware outside the adapter

Two places intentionally hold their own knowledge and may need a small edit:

1. **`src/execution/smokeRun.ts`** — entrypoint/port detection. Highly
   framework-specific (which script is long-lived, where the port comes from),
   so it reads manifests directly rather than pretending to be generic.
2. **`src/orchestration/prompts.ts`** and **`nextSteps.ts`** — scaffold
   conventions and setup instructions. These are prose for the model and the
   user, not dispatch logic.

Also note `src/execution/packageManager.ts` is JavaScript-specific
(npm/pnpm/yarn). A stack with competing build tools does that detection
inside its own adapter — see `detectBuildTool` in `javaAdapter.ts` for the
Maven-vs-Gradle-vs-wrapper case.

## Lessons from the stacks already added

These cost real debugging; check them against any new adapter.

1. **Your diagnostic rule must decline output that is not yours.** Several
   toolchains share a shape: tsc and MSBuild both emit
   `file(line,col): error CODE: message`, and javac's `file:line: error: msg`
   is close to Go's `file:line:col: msg`. Anchor on something distinctive (a
   code prefix, a file extension) or the lower-priority rule will claim the
   other's diagnostics and route them to the wrong repair advice.
2. **Never invent a position.** When a compiler reports no column (javac) or
   no position at all (MSBuild project errors), use 1 rather than guessing.
   A wrong line sends the repair pass editing the wrong code.
3. **Report the tool's own tally, not a count of parsed items.** Every
   structured format carries a summary (`<testsuite tests=... failures=...>`,
   TRX `<Counters>`, Maven's `Tests run:` line). Trusting it means a report
   whose individual entries fail to parse still produces honest numbers.
4. **A non-zero exit with zero failed tests is `error`, not `failed`.** It
   means the build or the test command broke. Reporting `failed` sends the
   healing loop hunting for a test to fix that does not exist.
5. **Prefer a project-pinned tool over the system one.** `mvnw`/`gradlew`
   pin the build-tool version a generated project expects; the system tool
   may be too old and fail with an error that looks nothing like a version
   problem. Same instinct as detecting pnpm from `pnpm-workspace.yaml`.
6. **Long-starting stacks need a bigger smoke budget.** `SmokeTarget.minTimeoutMs`
   raises (never lowers) the readiness wait. `spring-boot:run` resolves
   dependencies, compiles, and boots a JVM — far past the 30s that is generous
   for vite, and treating that as a crash fails a healthy app.
7. **Force the port; ignore the project's own dev config.** launchSettings.json
   and application.properties are developer-machine configuration, are often
   absent in generated projects, and may bind https with an untrusted
   certificate or a random port. Overriding on the command line is immune to
   all of it.
8. **Weigh the smoke run higher for convention-driven frameworks.** Spring
   wires by annotation and component scanning, so a misplaced `@Service`
   compiles perfectly and fails only at startup. The build gate cannot see
   that class of bug at all.
