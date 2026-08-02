/**
 * README verification — does the generated project ship the documentation
 * the scaffold prompt promises?
 *
 * The scaffold prompts REQUIRE a detailed root README.md with four sections
 * (Overview, Installation, Running Locally, Deployment for AWS and Azure).
 * But that requirement is prompt-enforced, and prompts are soft: generation
 * sometimes drops low-priority files (the same class of miss that motivated
 * manifestReferences.ts), and nothing downstream notices until a human opens
 * the folder. This module closes the loop mechanically — it reads the real
 * file and reports what is missing, so a skipped or thin README shows up in
 * the verification report instead of going silent.
 *
 * No `vscode` import — pure, unit tested.
 */

/** The subset of the filesystem the checker needs. */
export interface ReadmeFs {
  exists(p: string): boolean;
  readFile(p: string): string | undefined;
}

export interface ReadmeCheckResult {
  /** True when a root README.md exists and has all four required sections. */
  ok: boolean;
  /** One line per problem; empty when ok. */
  problems: string[];
  /** Human summary line for the report. */
  summary: string;
}

/**
 * The required section headers, matched loosely (## Overview, # Overview,
 * "Overview" anywhere as a heading) because the model varies casing and
 * heading depth. Deployment needs the AWS/Azure angle to count — a generic
 * "deploy" heading without either provider does not satisfy the requirement.
 */
const REQUIRED_SECTIONS: Array<{ key: string; label: string; pattern: RegExp }> = [
  { key: "overview", label: "Overview", pattern: /^#{1,6}\s.*overview/im },
  { key: "installation", label: "Installation", pattern: /^#{1,6}\s.*(install|setup|prerequisite)/im },
  { key: "running", label: "Running Locally", pattern: /^#{1,6}\s.*(running|run|usage|getting started|local)/im },
  {
    key: "deployment",
    label: "Deployment (AWS and Azure)",
    pattern: /^#{1,6}\s.*deploy/im,
  },
];

/** Both cloud providers must be named somewhere for the deployment section to count. */
const PROVIDER_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "AWS", pattern: /\b(AWS|Amazon Web Services|S3|CloudFront|EC2|ECS|Lambda|Elastic Beanstalk|Amplify)\b/i },
  { label: "Azure", pattern: /\b(Azure|App Service|Static Web Apps|Azure Functions|Blob Storage|Container Apps)\b/i },
];

/**
 * Check the project's root README.md for existence and the four required
 * sections. Pure given the fs shim.
 */
export function checkProjectReadme(root: string, fs: ReadmeFs): ReadmeCheckResult {
  const path = `${root.replace(/[/\\]+$/, "")}/README.md`;
  const problems: string[] = [];

  if (!fs.exists(path)) {
    return {
      ok: false,
      problems: ["No README.md at the project root — the scaffold prompt requires one."],
      summary: "❌ README.md missing at project root.",
    };
  }

  const content = fs.readFile(path) ?? "";
  if (content.trim().length < 200) {
    problems.push("README.md is present but too short to document the project (< 200 chars).");
  }

  for (const s of REQUIRED_SECTIONS) {
    if (!s.pattern.test(content)) {
      problems.push(`README.md is missing a "${s.label}" section.`);
    }
  }

  // The deployment requirement is specifically AWS and Azure; a deploy
  // section that names neither is not the deliverable.
  if (/^#{1,6}\s.*deploy/im.test(content)) {
    for (const p of PROVIDER_PATTERNS) {
      if (!p.pattern.test(content)) {
        problems.push(`README.md deployment section does not mention ${p.label}.`);
      }
    }
  }

  const ok = problems.length === 0;
  return {
    ok,
    problems,
    summary: ok
      ? "✅ README.md present with Overview, Installation, Running Locally, and Deployment (AWS + Azure) sections."
      : `❌ README.md incomplete — ${problems.length} problem(s).`,
  };
}

/** Render the check as report lines. */
export function formatReadmeReport(result: ReadmeCheckResult): string[] {
  const lines = ["### Documentation (README)", `- ${result.summary}`];
  for (const p of result.problems) {
    lines.push(`  - ${p}`);
  }
  return lines;
}
