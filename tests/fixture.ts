// A tiny repository with one real bug, its own test runner and a bare "GitHub" remote.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

for (const [name, value] of Object.entries({
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
})) process.env[name] = value;

export const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Runs every exported test* function of the given files (or all tests/*.test.mjs). Exit 2: a file did not load. */
const RUNNER = `import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
let files = process.argv.slice(2);
if (files.length === 0) files = readdirSync("tests").filter((f) => f.endsWith(".test.mjs")).sort().map((f) => "tests/" + f);
let failed = 0;
for (const file of files) {
  let mod;
  try { mod = await import(pathToFileURL(resolve(file)).href); }
  catch (error) { console.log("ERROR " + file + ": " + error.message); process.exit(2); }
  for (const [name, fn] of Object.entries(mod)) {
    if (!name.startsWith("test") || typeof fn !== "function") continue;
    try { await fn(); console.log("PASSED " + file + "::" + name); }
    catch (error) { failed++; console.log((error.name === "SetupError" ? "ERROR " : "FAILED ") + file + "::" + name + " - " + error.message); }
  }
}
process.exit(failed > 0 ? 1 : 0);
`;

export const BUGGY_LIB = `export function clamp(x, lo, hi) {
  return Math.min(x, hi);
}

export function double(x) {
  return x * 2;
}
`;

export const FIXED_LIB = BUGGY_LIB.replace("return Math.min(x, hi);", "return Math.max(lo, Math.min(x, hi));");

export const REPRODUCER = {
  path: "tests/maintainerd_clamp_lower.test.mjs",
  content: `import { clamp } from "../lib.mjs";

export function testLowerBound() {
  const got = clamp(-5, 0, 10);
  if (got !== 0) throw new Error("clamp(-5, 0, 10) gave " + got + ", expected 0");
}
`,
};

export const PASSING_TEST = {
  path: "tests/maintainerd_clamp_inside.test.mjs",
  content: `import { clamp } from "../lib.mjs";

export function testInside() {
  if (clamp(5, 0, 10) !== 5) throw new Error("expected 5");
}
`,
};

export const BROKEN_TEST = {
  path: "tests/maintainerd_broken.test.mjs",
  content: `import { nothing } from "../missing.mjs";\nexport function testNothing() { nothing(); }\n`,
};

export type Fixture = { root: string; origin: string; project: string; configPath: string; cleanup: () => void };

export function makeFixture(overrides: Record<string, unknown> = {}): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "maintainerd-test-"));
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  const project = path.join(root, "project");
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "--quiet", "-b", "main", seed]);
  mkdirSync(path.join(seed, "tests"));
  writeFileSync(path.join(seed, "lib.mjs"), BUGGY_LIB);
  writeFileSync(path.join(seed, "run-tests.mjs"), RUNNER);
  writeFileSync(
    path.join(seed, "tests", "basic.test.mjs"),
    `import { clamp, double } from "../lib.mjs";\nexport function testUpper() { if (clamp(20, 0, 10) !== 10) throw new Error("upper"); }\nexport function testDouble() { if (double(2) !== 4) throw new Error("double"); }\n`,
  );
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "init");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "--quiet", "origin", "main");
  execFileSync("git", ["clone", "--quiet", origin, project]);

  const configPath = path.join(root, "fleet.json");
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        huntEveryHours: 6,
        models: {
          terra: { instanceId: "codex", model: "gpt-6.1-terra", label: "GPT-6.1 Terra", options: { reasoningEffort: "high" } },
          hydrogen: { instanceId: "antigravity", model: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", options: { thought_level: "high" } },
          flash: { instanceId: "opencode", model: "deepseek/deepseek-flash", label: "DeepSeek V4.1 Flash 1017", options: { variant: "high" } },
        },
        hunters: [
          { name: "terra", model: "terra" },
          { name: "hydrogen", model: "hydrogen" },
          { name: "flash-1", model: "flash" },
          { name: "flash-2", model: "flash" },
          { name: "flash-3", model: "flash" },
        ],
        skeptics: ["terra", "hydrogen"],
        fixer: "terra",
        repos: [
          {
            name: "fixture",
            project,
            github: "o/r",
            testDirs: ["tests"],
            test: { command: ["node", "run-tests.mjs"], brokenExitCodes: [2], failedPattern: "^FAILED (\\S+)", errorPattern: "^ERROR (\\S+::\\S+)", passedPattern: "^PASSED (\\S+)", timeoutSeconds: 60 },
            protectedPaths: [".github/", "conftest.py", "run-tests.mjs"],
          },
        ],
        ...overrides,
      },
      null,
      2,
    ),
  );
  process.env.MAINTAINERD_CONFIG = configPath;
  return { root, origin, project, configPath, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Commits `lib` on top of `base` in a fresh worktree of the project, as a fixer would, and returns the commit. */
export function commitInWorktree(project: string, base: string, files: Record<string, string>, message: string): { dir: string; commit: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "maintainerd-fixer-"));
  rmSync(dir, { recursive: true });
  git(project, "worktree", "add", "--quiet", "--detach", dir, base);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", message);
  return { dir, commit: git(dir, "rev-parse", "HEAD") };
}

/** Adds a commit in an existing worktree. */
export function commitMore(dir: string, files: Record<string, string>, message: string): string {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}
