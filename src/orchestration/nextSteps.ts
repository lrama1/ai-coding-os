/**
 * Developer next steps — how to actually run what was just generated.
 *
 * The old handoff said things like "Run npm run dev." for whatever command
 * names happened to appear in worker output — prose with the command buried
 * inside a sentence, nothing for Python at all, and no answer to the first
 * question every developer asks a fresh backend ("do I need a venv?").
 * This module derives setup/run steps from the FILES that exist: manifests
 * name their own package manager, requirements.txt implies a venv, and a
 * client/server split implies two terminals. Steps carry their commands as
 * markdown inline code so every renderer (Flow Graph, sidebar, result text)
 * can show them as commands rather than sentences.
 *
 * No `vscode` import — unit tested directly.
 */

export interface GeneratedFileInfo {
  /** Project-relative path, forward slashes. */
  path: string;
  /** File content where available (manifests are inspected). */
  content?: string;
}

export interface NextStep {
  /** One-line instruction. May contain markdown `inline code`. */
  text: string;
  /** Optional exact command(s) to run, shown as a code block. */
  commands?: string[];
  /** Directory the commands run from, project-relative ("." for root). */
  cwd?: string;
}

const dirOf = (p: string): string => {
  const norm = p.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  return idx < 0 ? "." : norm.slice(0, idx);
};

const nameOf = (p: string): string => p.replace(/\\/g, "/").split("/").pop() ?? p;

/** Parse JSON leniently; manifests here were validated at generation time. */
function tryJson(content: string | undefined): any {
  if (!content) return undefined;
  try {
    return JSON.parse(content);
  } catch {
    return undefined;
  }
}

/**
 * Build stack-aware setup-and-run steps from the generated files.
 *
 * Order matters: install before run, backend before frontend (the UI
 * usually needs the API up), and the venv question answered before pip is
 * mentioned — that exact question ("do I need to create a venv before
 * running the backend?") went unanswered by the old prose handoff.
 */
export function buildSetupSteps(files: GeneratedFileInfo[]): NextStep[] {
  const steps: NextStep[] = [];
  const paths = files.map((f) => f.path.replace(/\\/g, "/"));

  // ── Python backends ──
  const requirementFiles = files.filter((f) => nameOf(f.path) === "requirements.txt");
  const pyprojectFiles = files.filter((f) => nameOf(f.path) === "pyproject.toml");
  for (const req of requirementFiles) {
    const dir = dirOf(req.path);
    const label = dir === "." ? "the project root" : `\`${dir}\``;
    steps.push({
      text:
        `Python backend in ${label}: create a virtual environment first (recommended — it keeps ` +
        `these dependencies out of your global Python), then install and run:`,
      cwd: dir,
      commands: [
        "python -m venv .venv",
        process.platform === "win32" ? ".venv\\Scripts\\activate" : "source .venv/bin/activate",
        "pip install -r requirements.txt",
        ...pythonRunCommand(files, dir),
      ],
    });
  }
  for (const py of pyprojectFiles) {
    const dir = dirOf(py.path);
    if (requirementFiles.some((r) => dirOf(r.path) === dir)) continue; // already covered
    steps.push({
      text: `Python package in ${dir === "." ? "the project root" : `\`${dir}\``}: create a venv, then install in editable mode:`,
      cwd: dir,
      commands: [
        "python -m venv .venv",
        process.platform === "win32" ? ".venv\\Scripts\\activate" : "source .venv/bin/activate",
        "pip install -e .",
        ...pythonRunCommand(files, dir),
      ],
    });
  }

  // ── JavaScript/TypeScript packages ──
  const rootPkg = files.find((f) => f.path.replace(/\\/g, "/") === "package.json");
  const isPnpm = paths.some((p) => p === "pnpm-workspace.yaml") || manifestDeclaresPnpm(rootPkg);
  const pm = isPnpm ? "pnpm" : "npm";
  const workspaceRootHandlesAll = !!rootPkg && (isPnpm || !!tryJson(rootPkg.content)?.workspaces);

  if (rootPkg) {
    const pkg = tryJson(rootPkg.content);
    const commands: string[] = [`${pm} install`];
    const dev = pickRunScript(pkg);
    if (dev) commands.push(`${pm} run ${dev}`);
    steps.push({
      text: workspaceRootHandlesAll
        ? `Install all JavaScript workspace dependencies from the project root (one install covers every package):`
        : `Install and start the JavaScript app from the project root:`,
      cwd: ".",
      commands,
    });
  }

  // Member packages with their own dev servers, when the root does not
  // orchestrate them (no workspaces declaration).
  if (!workspaceRootHandlesAll) {
    for (const f of files) {
      if (nameOf(f.path) !== "package.json" || dirOf(f.path) === ".") continue;
      const pkg = tryJson(f.content);
      const dev = pickRunScript(pkg);
      if (!dev) continue;
      const dir = dirOf(f.path);
      steps.push({
        text: `Start \`${pkg?.name ?? dir}\`:`,
        cwd: dir,
        commands: [`${pm} install`, `${pm} run ${dev}`],
      });
    }
  }

  // ── .NET solutions and projects ──
  steps.push(...dotnetSteps(files));

  // ── JVM (Maven / Gradle) ──
  steps.push(...javaSteps(files));

  // ── .env files the user must fill in ──
  const envExamples = files.filter((f) => /(^|\/)\.env(\.example|\.sample|\.template)?$/.test(f.path.replace(/\\/g, "/")));
  for (const env of envExamples) {
    const keys = (env.content ?? "")
      .split(/\r?\n/)
      .map((line) => line.match(/^([A-Z][A-Z0-9_]+)\s*=/)?.[1])
      .filter((k): k is string => !!k)
      .slice(0, 6);
    if (keys.length > 0) {
      const isExample = /\.(example|sample|template)$/.test(env.path);
      steps.push({
        text:
          `${isExample ? `Copy \`${env.path}\` to \`.env\` and set` : `Set the values in \`${env.path}\`:`} ` +
          keys.map((k) => `\`${k}\``).join(", ") +
          (keys.some((k) => /KEY|TOKEN|SECRET/.test(k)) ? " (API keys are not generated for you)." : "."),
      });
    }
  }

  return steps;
}

/**
 * Setup and run steps for a generated .NET project.
 *
 * A solution absorbs its projects: `dotnet restore`/`run` at the solution
 * level covers every project, so listing each one separately would just be
 * noise. The run step targets the WEB project specifically — `dotnet run` in
 * a solution directory with several projects fails with "found more than one
 * project", which reads like a generation bug when it is only ambiguity.
 *
 * The required SDK version is named because a machine with .NET 8 installed
 * cannot build a net9.0 project, and the resulting NETSDK1045 message is not
 * obviously an environment problem to someone new to the stack.
 */
function dotnetSteps(files: GeneratedFileInfo[]): NextStep[] {
  const projectFiles = files.filter((f) => /\.(cs|fs|vb)proj$/i.test(f.path));
  if (projectFiles.length === 0) return [];

  const solution = files.find((f) => /\.sln$/i.test(f.path));
  const webProject = projectFiles.find((f) => /Sdk\s*=\s*"Microsoft\.NET\.Sdk\.Web"/i.test(f.content ?? ""));
  const testProject = projectFiles.find(
    (f) => /tests?\./i.test(nameOf(f.path)) || /Microsoft\.NET\.Test\.Sdk|xunit|NUnit|MSTest/i.test(f.content ?? "")
  );

  // Target framework, e.g. "net9.0" → the SDK the user must have.
  const framework = projectFiles
    .map((f) => f.content?.match(/<TargetFramework>\s*(net[\d.]+)\s*<\/TargetFramework>/i)?.[1])
    .find((v): v is string => !!v);

  const restoreTarget = solution ? ` ${solution.path.replace(/\\/g, "/")}` : "";
  const commands = [`dotnet restore${restoreTarget}`, `dotnet build${restoreTarget} --nologo`];
  if (webProject) {
    commands.push(`dotnet run --project ${webProject.path.replace(/\\/g, "/")}`);
  }

  const steps: NextStep[] = [
    {
      text:
        `.NET ${solution ? "solution" : "project"}: restore packages, build, then run` +
        (framework ? ` (needs the ${framework.replace(/^net/, ".NET ")} SDK — check with \`dotnet --list-sdks\`)` : "") +
        ":",
      cwd: ".",
      commands,
    },
  ];

  if (testProject) {
    steps.push({
      text: "Run the .NET test suite:",
      cwd: ".",
      commands: [`dotnet test${restoreTarget}`],
    });
  }
  return steps;
}

/**
 * Setup and run steps for a generated JVM project.
 *
 * Two things a newcomer needs told explicitly:
 *  1. Which JDK. A machine with JDK 17 cannot build a release-21 project, and
 *     "invalid target release: 21" does not read as an environment problem.
 *  2. Whether to use the wrapper. `./mvnw` and `./gradlew` pin the build-tool
 *     version; recommending bare `mvn` when a wrapper exists invites a
 *     version mismatch that looks like a code error.
 */
function javaSteps(files: GeneratedFileInfo[]): NextStep[] {
  const pom = files.find((f) => nameOf(f.path) === "pom.xml" && dirOf(f.path) === ".")
    ?? files.find((f) => nameOf(f.path) === "pom.xml");
  const gradleBuild = files.find((f) => /^build\.gradle(\.kts)?$/.test(nameOf(f.path)));
  if (!pom && !gradleBuild) return [];

  const isMaven = !!pom;
  const manifest = pom ?? gradleBuild!;
  const content = manifest.content ?? "";

  // The wrapper is only usable if it was actually generated.
  const hasWrapper = files.some((f) => {
    const name = nameOf(f.path);
    return isMaven ? /^mvnw(\.cmd)?$/.test(name) : /^gradlew(\.bat)?$/.test(name);
  });
  const tool = isMaven
    ? (hasWrapper ? "./mvnw" : "mvn")
    : (hasWrapper ? "./gradlew" : "gradle");

  const javaVersion =
    content.match(/<java\.version>\s*([\d.]+)\s*<\/java\.version>/i)?.[1] ??
    content.match(/<maven\.compiler\.release>\s*([\d.]+)\s*<\/maven\.compiler\.release>/i)?.[1] ??
    content.match(/JavaVersion\.VERSION_([\d_]+)/)?.[1]?.replace(/_/g, ".") ??
    content.match(/languageVersion\s*=\s*JavaLanguageVersion\.of\((\d+)\)/)?.[1] ??
    content.match(/sourceCompatibility\s*=\s*['"]?([\d.]+)/)?.[1];

  // Gradle declares Spring Boot by PLUGIN ID (`org.springframework.boot`),
  // which has no hyphen — matching only "spring-boot" misses every Gradle
  // project and downgrades it to a plain `gradle build`.
  const isSpringBoot = /spring-boot|org\.springframework\.boot/i.test(content);
  const runCommand = isSpringBoot
    ? (isMaven ? `${tool} spring-boot:run` : `${tool} bootRun`)
    : (isMaven ? `${tool} package` : `${tool} build`);

  const steps: NextStep[] = [
    {
      text:
        `${isSpringBoot ? "Spring Boot" : "JVM"} app (${isMaven ? "Maven" : "Gradle"}): build then run` +
        (javaVersion ? ` — needs JDK ${javaVersion} or newer (check with \`java -version\`)` : "") +
        (hasWrapper ? ". The wrapper pins the build-tool version, so prefer it over a system install" : "") +
        ":",
      cwd: ".",
      commands: [
        isMaven ? `${tool} -B test-compile` : `${tool} classes testClasses`,
        runCommand,
      ],
    },
  ];

  if (/junit|spring-boot-starter-test|testng|testImplementation/i.test(content)) {
    steps.push({
      text: "Run the JVM test suite:",
      cwd: ".",
      commands: [isMaven ? `${tool} -B test` : `${tool} test`],
    });
  }
  return steps;
}

/** A plausible run command for a Python backend directory. */
function pythonRunCommand(files: GeneratedFileInfo[], dir: string): string[] {
  const inDir = (name: string) => files.some((f) => f.path.replace(/\\/g, "/") === (dir === "." ? name : `${dir}/${name}`));
  const contentOf = (name: string) =>
    files.find((f) => f.path.replace(/\\/g, "/") === (dir === "." ? name : `${dir}/${name}`))?.content ?? "";

  // FastAPI/uvicorn is the overwhelmingly common generated shape.
  for (const entry of ["main.py", "app.py", "app/main.py", "src/main.py"]) {
    if (!inDir(entry)) continue;
    const body = contentOf(entry);
    const module = entry.replace(/\.py$/, "").replace(/\//g, ".");
    if (/uvicorn|fastapi/i.test(body)) return [`uvicorn ${module}:app --reload`];
    if (/flask/i.test(body)) return [`flask --app ${module} run --debug`];
    return [`python ${entry}`];
  }
  return [];
}

function manifestDeclaresPnpm(pkg: GeneratedFileInfo | undefined): boolean {
  const parsed = tryJson(pkg?.content);
  if (!parsed) return false;
  if (typeof parsed.packageManager === "string" && parsed.packageManager.startsWith("pnpm")) return true;
  const deps: Record<string, unknown> = { ...parsed.dependencies, ...parsed.devDependencies };
  return Object.values(deps).some((v) => typeof v === "string" && v.startsWith("workspace:"));
}

function pickRunScript(pkg: any): string | undefined {
  const scripts = pkg?.scripts ?? {};
  for (const name of ["dev", "start", "serve"]) {
    if (typeof scripts[name] === "string") return name;
  }
  return undefined;
}

/**
 * Render steps as markdown for the run summary: instruction line, then the
 * commands as a fenced block with the directory as a comment.
 */
export function formatStepsMarkdown(steps: NextStep[]): string[] {
  return steps.map((step) => {
    if (!step.commands || step.commands.length === 0) return step.text;
    const cd = step.cwd && step.cwd !== "." ? [`cd ${step.cwd}`] : [];
    return `${step.text}\n\n\`\`\`sh\n${[...cd, ...step.commands].join("\n")}\n\`\`\``;
  });
}
