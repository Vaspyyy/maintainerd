// maintainerd: a bug-hunting fleet that runs as a T3 Code workflow.
//
// Three workflows live in this file:
//   maintainerd       wakes every 30 minutes and starts a hunt for each repository that is due.
//   maintainerd-hunt  one round on one repository: hunters search, the referee runs their
//                     tests, skeptics try to refute what survives, confirmed bugs become issues.
//   maintainerd-bug   one confirmed bug: asks the owner, then a fixer fixes it, the referee
//                     verifies, the controller pushes and opens the pull request, and fixes
//                     review or CI problems until the PR is merged or closed.
//
// T3 loads this file from ~/.t3/workflows (scripts/install.sh copies it there). T3 provides the
// globals T3, Effect, Schema, Option, Duration and Schedule. Everything that touches the outside
// world (git, the test command, gh, the store, GitHub issues) runs inside a step, so a replay
// after a restart never repeats it.

import { spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------------------------

export type ModelRef = {
  instanceId: string;
  model: string;
  options: { id: string; value: string | boolean }[];
  label: string;
  family: string;
};

export type TestConfig = {
  command: string[];
  env: Record<string, string>;
  brokenExitCodes: number[];
  failedPattern: string;
  /** Tests that errored (setup, fixtures). They count against a fix, but never as proof of a bug. */
  errorPattern: string;
  /** When set, a fix must show the reproducer's tests by name as passed, not just exit 0. */
  passedPattern: string;
  timeoutSeconds: number;
};

export type RepoConfig = {
  name: string;
  enabled: boolean;
  project: string;
  remote: string;
  branch: string;
  github: string;
  testDirs: string[];
  /** Paths a fixer may not touch: "dir/" for a folder, a bare name for that file anywhere. */
  protectedPaths: string[];
  reproducerExample: string;
  test: TestConfig;
  autoFix: boolean;
  labels: string[];
};

export type FleetConfig = {
  enabled: boolean;
  huntEveryHours: number;
  runtimeMode: string;
  maxFindingsPerHunter: number;
  hunterTimeoutMinutes: number;
  skepticTimeoutMinutes: number;
  fixerTimeoutMinutes: number;
  maxFixAttempts: number;
  maxPrRevisions: number;
  approvalTimeoutDays: number;
  models: Record<string, ModelRef>;
  hunters: { name: string; model: string }[];
  skeptics: string[];
  fixer: string;
  lenses: string[];
  repos: RepoConfig[];
};

/** Where fleet.json lives: $MAINTAINERD_CONFIG, or ~/.config/maintainerd/fleet.json. */
export const configPath = () => process.env.MAINTAINERD_CONFIG ?? path.join(homedir(), ".config", "maintainerd", "fleet.json");

/** Files that decide how tests run, across common ecosystems, so a fix cannot quietly switch them off. */
export const DEFAULT_PROTECTED = [
  ".github/",
  "conftest.py", "pytest.ini", "tox.ini", "setup.cfg", "pyproject.toml", "noxfile.py",
  "package.json", "jest.config.js", "jest.config.cjs", "jest.config.mjs", "jest.config.ts",
  "vitest.config.js", "vitest.config.mjs", "vitest.config.ts", "vitest.config.mts",
  "Makefile", "Cargo.toml",
];

export const DEFAULT_LENSES = [
  "Round trips: loading, editing and saving must keep everything the edit did not touch (comments, order, unknown fields, formatting).",
  "Edge-case input: empty, missing, duplicated, Unicode, very large and boundary values.",
  "Contracts: behavior that disagrees with the docs, docstrings, type hints, names or error messages.",
  "Composition: several operations in a row, pending changes, overrides and inheritance interacting.",
  "Failure paths: malformed input and rejected operations must fail cleanly without corrupting state.",
  "Cross-module agreement: two places that compute the same fact (IDs, references, lookups) separately and can disagree.",
];

const RUNTIME_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"];

export function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return value;
}

type Obj = Record<string, unknown>;

const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads fleet.json into a complete configuration, or throws with every problem it found. */
export function parseConfig(raw: unknown, source = "fleet.json"): FleetConfig {
  const problems: string[] = [];
  const root: Obj = isObject(raw) ? raw : (problems.push("the file must hold one JSON object"), {});

  const text = (o: Obj, key: string, where: string, fallback?: string): string => {
    const value = o[key];
    if (value === undefined && fallback !== undefined) return fallback;
    if (typeof value !== "string" || value.trim() === "") {
      problems.push(`${where}.${key} must be non-empty text`);
      return fallback ?? "";
    }
    return value;
  };
  const number = (o: Obj, key: string, where: string, fallback: number, min = 0): number => {
    const value = o[key];
    if (value === undefined) return fallback;
    if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
      problems.push(`${where}.${key} must be a number of at least ${min}`);
      return fallback;
    }
    return value;
  };
  const flag = (o: Obj, key: string, where: string, fallback: boolean): boolean => {
    const value = o[key];
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") {
      problems.push(`${where}.${key} must be true or false`);
      return fallback;
    }
    return value;
  };
  const texts = (o: Obj, key: string, where: string, fallback?: string[]): string[] => {
    const value = o[key];
    if (value === undefined && fallback !== undefined) return fallback;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim() === "")) {
      problems.push(`${where}.${key} must be a list of non-empty texts`);
      return fallback ?? [];
    }
    return value as string[];
  };

  const models: Record<string, ModelRef> = {};
  const rawModels = root.models;
  if (!isObject(rawModels) || Object.keys(rawModels).length === 0) {
    problems.push("models must name at least one model, as in \"terra\": { \"instanceId\": \"codex\", \"model\": \"gpt-6.1-terra\" }");
  } else {
    for (const [key, value] of Object.entries(rawModels)) {
      const where = `models.${key}`;
      if (!isObject(value)) {
        problems.push(`${where} must be an object`);
        continue;
      }
      const instanceId = text(value, "instanceId", where);
      const model = text(value, "model", where);
      const rawOptions = value.options ?? {};
      const options: { id: string; value: string | boolean }[] = [];
      if (!isObject(rawOptions)) problems.push(`${where}.options must be an object such as { "reasoningEffort": "high" }`);
      else
        for (const [id, option] of Object.entries(rawOptions)) {
          if (typeof option !== "string" && typeof option !== "boolean") problems.push(`${where}.options.${id} must be text or true/false`);
          else options.push({ id, value: option });
        }
      const family = typeof value.family === "string" && value.family.trim() !== ""
        ? value.family
        : instanceId === "opencode" ? (model.split("/")[0] ?? model) : instanceId;
      models[key] = { instanceId, model, options, label: text(value, "label", where, model), family };
    }
  }
  const knownModel = (key: string, where: string) => {
    if (!(key in models)) problems.push(`${where} names the model "${key}", which models does not define`);
  };

  const hunters: { name: string; model: string }[] = [];
  if (!Array.isArray(root.hunters) || root.hunters.length === 0) problems.push("hunters must list at least one hunter");
  else
    root.hunters.forEach((value, index) => {
      const where = `hunters[${index}]`;
      if (!isObject(value)) return problems.push(`${where} must be an object`);
      const name = text(value, "name", where);
      const model = text(value, "model", where);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) problems.push(`${where}.name must be lower-case letters, digits and dashes`);
      if (hunters.some((hunter) => hunter.name === name)) problems.push(`${where}.name "${name}" is used twice`);
      knownModel(model, `${where}.model`);
      hunters.push({ name, model });
    });

  const skeptics = texts(root, "skeptics", "config", Object.keys(models).slice(0, 2));
  skeptics.forEach((key, index) => knownModel(key, `skeptics[${index}]`));
  // The proof rule: every finding is checked by a model from another family than its finder.
  for (const hunter of hunters) {
    const family = models[hunter.model]?.family;
    if (family !== undefined && !skeptics.some((key) => models[key] !== undefined && models[key].family !== family))
      problems.push(`hunter "${hunter.name}" (family ${family}) has no skeptic from another model family; add one to skeptics`);
  }
  const fixer = text(root, "fixer", "config", Object.keys(models)[0] ?? "");
  knownModel(fixer, "fixer");

  const runtimeMode = text(root, "runtimeMode", "config", "full-access");
  if (!RUNTIME_MODES.includes(runtimeMode)) problems.push(`runtimeMode must be one of ${RUNTIME_MODES.join(", ")}`);

  const repos: RepoConfig[] = [];
  if (!Array.isArray(root.repos) || root.repos.length === 0) problems.push("repos must list at least one repository");
  else
    root.repos.forEach((value, index) => {
      const where = `repos[${index}]`;
      if (!isObject(value)) return problems.push(`${where} must be an object`);
      const name = text(value, "name", where);
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) problems.push(`${where}.name must be letters, digits, dots, dashes and underscores`);
      if (repos.some((repo) => repo.name === name)) problems.push(`${where}.name "${name}" is used twice`);
      const testDirs = texts(value, "testDirs", where, ["tests"]).map((dir) => dir.replace(/\/+$/, ""));
      const rawTest = isObject(value.test) ? value.test : (problems.push(`${where}.test must be an object with a command`), {});
      const command = texts(rawTest, "command", `${where}.test`).map(expandHome);
      const env: Record<string, string> = {};
      if (rawTest.env !== undefined) {
        if (!isObject(rawTest.env)) problems.push(`${where}.test.env must be an object of texts`);
        else
          for (const [key, envValue] of Object.entries(rawTest.env)) {
            if (typeof envValue !== "string") problems.push(`${where}.test.env.${key} must be text`);
            else env[key] = expandHome(envValue);
          }
      }
      const broken = rawTest.brokenExitCodes ?? [];
      if (!Array.isArray(broken) || broken.some((code) => !Number.isInteger(code))) problems.push(`${where}.test.brokenExitCodes must be a list of whole numbers`);
      const failedPattern = text(rawTest, "failedPattern", `${where}.test`, "^FAILED (\\S+)");
      const passedPattern = rawTest.passedPattern === undefined ? "" : String(rawTest.passedPattern);
      const errorPattern = rawTest.errorPattern === undefined ? "" : String(rawTest.errorPattern);
      for (const [name, pattern] of [["failedPattern", failedPattern], ["passedPattern", passedPattern], ["errorPattern", errorPattern]]) {
        try {
          new RegExp(pattern, "m");
        } catch {
          problems.push(`${where}.test.${name} is not a valid regular expression`);
        }
      }
      const pytest = command.some((part) => part.includes("pytest"));
      repos.push({
        name,
        enabled: flag(value, "enabled", where, true),
        project: expandHome(text(value, "project", where)),
        remote: text(value, "remote", where, "origin"),
        branch: text(value, "branch", where, "main"),
        github: text(value, "github", where),
        testDirs,
        protectedPaths: texts(value, "protectedPaths", where, DEFAULT_PROTECTED),
        reproducerExample: text(
          value,
          "reproducerExample",
          where,
          pytest ? `${testDirs[0]}/test_maintainerd_<name>.py` : `${testDirs[0]}/maintainerd_<name>.<same extension as the other tests>`,
        ),
        test: {
          command,
          env,
          brokenExitCodes: Array.isArray(broken) ? (broken as number[]) : [],
          failedPattern,
          errorPattern,
          passedPattern,
          timeoutSeconds: number(rawTest, "timeoutSeconds", `${where}.test`, 900, 10),
        },
        autoFix: flag(value, "autoFix", where, false),
        labels: texts(value, "labels", where, []),
      });
    });

  const config: FleetConfig = {
    enabled: flag(root, "enabled", "config", true),
    huntEveryHours: number(root, "huntEveryHours", "config", 6, 0.5),
    runtimeMode,
    maxFindingsPerHunter: number(root, "maxFindingsPerHunter", "config", 3, 1),
    hunterTimeoutMinutes: number(root, "hunterTimeoutMinutes", "config", 45, 5),
    skepticTimeoutMinutes: number(root, "skepticTimeoutMinutes", "config", 20, 5),
    fixerTimeoutMinutes: number(root, "fixerTimeoutMinutes", "config", 90, 10),
    maxFixAttempts: number(root, "maxFixAttempts", "config", 3, 1),
    maxPrRevisions: number(root, "maxPrRevisions", "config", 3, 0),
    approvalTimeoutDays: number(root, "approvalTimeoutDays", "config", 14, 1),
    models,
    hunters,
    skeptics,
    fixer,
    lenses: texts(root, "lenses", "config", DEFAULT_LENSES),
    repos,
  };
  if (problems.length > 0) throw new Error(`${source} has problems: ${problems.join("; ")}.`);
  return config;
}

export function loadConfig(file = configPath()): FleetConfig {
  if (!existsSync(file)) throw new Error(`No fleet configuration at ${file}. Copy fleet.example.json there (scripts/install.sh does).`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(raw, file);
}

export function repoNamed(config: FleetConfig, name: string): RepoConfig {
  const repo = config.repos.find((candidate) => candidate.name === name);
  if (repo === undefined) throw new Error(`fleet.json has no repository named "${name}" (it has ${config.repos.map((r) => r.name).join(", ")}).`);
  return repo;
}

/** What T3 needs to start an agent on this model. */
export const modelSelection = (model: ModelRef) => ({ instanceId: model.instanceId, model: model.model, options: model.options });

// ---------------------------------------------------------------------------------------------
// Running commands
// ---------------------------------------------------------------------------------------------

export type ExecResult = { code: number; stdout: string; stderr: string; timedOut: boolean; signal?: string | null };
export type ExecOptions = { cwd?: string; env?: Record<string, string>; timeoutMs?: number; input?: string };

/** Runs a program with an argument list (never a shell). Resolves with its exit code; never throws for one. */
export function realExec(command: string, args: string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    // Its own process group, so a timeout can stop the whole tree (pytest workers, npm scripts),
    // not just the direct child while grandchildren keep the pipes open.
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    // Keep the newest 32 MB of each stream: test runners print their summary at the end.
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const sizes = new Map<Buffer[], number>([[out, 0], [err, 0]]);
    const keep = (into: Buffer[]) => (chunk: Buffer) => {
      into.push(chunk);
      let size = (sizes.get(into) ?? 0) + chunk.length;
      while (size > 32 * 1024 * 1024 && into.length > 1) size -= (into.shift() as Buffer).length;
      sizes.set(into, size);
    };
    child.stdout.on("data", keep(out));
    child.stderr.on("data", keep(err));
    let timedOut = false;
    let settled = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      resolve({
        code: code ?? (signal ? 128 : 1),
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
        signal: signal ?? null,
      });
    };
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // The group is already gone.
      }
    };
    /** Whatever still holds a pipe after `ms`, stop waiting for it and finish with this result. */
    const stopWaiting = (ms: number, code: number | null, signal: NodeJS.Signals | null) => {
      if (grace) return;
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(code, signal);
      }, ms);
    };
    const timer = options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          killGroup();
          child.kill("SIGKILL");
          stopWaiting(5000, null, "SIGKILL");
        }, options.timeoutMs);
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      settled = true;
      reject(new Error(`Could not run ${command}: ${error.message}`));
    });
    // When the command itself exits, leftovers in its group (a test server, a daemon) are stopped
    // too, and the result is the command's own exit code even if a leftover held a pipe open.
    child.on("exit", (code, signal) => {
      killGroup();
      stopWaiting(5000, code, signal);
    });
    child.on("close", finish);
    child.stdin.on("error", () => {});
    child.stdin.end(options.input ?? "");
  });
}

/** Every outside command goes through here, so tests can stand in for gh. */
export const io = { exec: realExec };

async function git(repoDir: string, args: string[], options: ExecOptions = {}): Promise<string> {
  const result = await io.exec("git", ["-C", repoDir, ...args], options);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim().slice(0, 800)}`);
  return result.stdout.trim();
}

async function gitOk(repoDir: string, args: string[]): Promise<boolean> {
  return (await io.exec("git", ["-C", repoDir, ...args])).code === 0;
}

/**
 * Fetches the branch and returns its newest commit. Retries, because two runs fetching the same
 * repository at once make one of them fail on git's ref lock.
 */
export async function fetchBranch(repo: RepoConfig): Promise<string> {
  let last = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await io.exec("git", ["-C", repo.project, "fetch", "--quiet", repo.remote, repo.branch]);
    if (result.code === 0) return git(repo.project, ["rev-parse", `${repo.remote}/${repo.branch}^{commit}`]);
    last = (result.stderr || result.stdout).trim();
    await new Promise((resolve) => setTimeout(resolve, 500 + attempt * 1500));
  }
  throw new Error(`git fetch ${repo.remote} ${repo.branch} failed: ${last.slice(0, 800)}`);
}

export function tail(text: string, lines = 60, chars = 6000): string {
  const kept = text.split("\n").slice(-lines).join("\n");
  return kept.length > chars ? kept.slice(-chars) : kept;
}

/** A plain JSON copy, which is what T3 stores for a step. */
export const plain = <A>(value: A): A => (value === undefined ? (null as A) : JSON.parse(JSON.stringify(value)));

// ---------------------------------------------------------------------------------------------
// The referee: deterministic checks in throwaway checkouts
// ---------------------------------------------------------------------------------------------

/** Runs `work` in a fresh detached checkout of `commit`, and removes the checkout afterwards. */
export async function withCheckout<A>(project: string, commit: string, work: (dir: string) => Promise<A>): Promise<A> {
  const parent = await mkdtemp(path.join(tmpdir(), "maintainerd-"));
  const dir = path.join(parent, "checkout");
  try {
    await git(project, ["worktree", "add", "--quiet", "--detach", dir, commit]);
    return await work(dir);
  } finally {
    await io.exec("git", ["-C", project, "worktree", "remove", "--force", dir]);
    await rm(parent, { recursive: true, force: true });
    await io.exec("git", ["-C", project, "worktree", "prune"]);
  }
}

/**
 * `failed`: tests that failed; `errored`: tests that errored in setup; `passed`: tests that passed
 * (when the config can see them). "failed" as a verdict needs a non-zero exit and a named failure
 * or error; a crash with no names is "broken".
 */
export type TestRun = { verdict: "passed" | "failed" | "broken"; exitCode: number; failed: string[]; errored: string[]; passed: string[]; tail: string };

const namesMatching = (pattern: string, output: string) =>
  pattern === "" ? [] : [...new Set([...output.matchAll(new RegExp(pattern, "gm"))].map((match) => match[1] ?? match[0]))].sort();

/** Runs the repository's test command on `targets` (the whole suite when empty) in `dir`. */
export async function runTests(test: TestConfig, dir: string, targets: string[]): Promise<TestRun> {
  const [command, ...args] = test.command;
  const result = await io.exec(command, [...args, ...targets], {
    cwd: dir,
    env: test.env,
    timeoutMs: test.timeoutSeconds * 1000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  const failed = namesMatching(test.failedPattern, output);
  const errored = namesMatching(test.errorPattern, output).filter((name) => !failed.includes(name));
  const passed = namesMatching(test.passedPattern, output);
  // "failed" needs the name of a failing test: a crash, a signal or an exit code the config calls
  // broken is not evidence about any test, so it counts as broken.
  const crashed = result.timedOut || Boolean(result.signal) || test.brokenExitCodes.includes(result.code);
  const verdict = crashed ? "broken" : result.code === 0 ? "passed" : failed.length + errored.length > 0 ? "failed" : "broken";
  const note = result.timedOut
    ? `\n[stopped after ${test.timeoutSeconds} seconds]`
    : result.signal ? `\n[killed by ${result.signal}]` : verdict === "broken" && !crashed ? `\n[exit ${result.code} without a failing test name]` : "";
  return { verdict, exitCode: result.code, failed, errored, passed, tail: `${tail(output)}${note}` };
}

export type ReproFile = { path: string; content: string };

/** Why these reproducer files cannot go into `dir`: only new files inside the test folders. */
export function reproducerProblems(files: readonly ReproFile[], testDirs: string[], dir: string, most = 3): string[] {
  const problems: string[] = [];
  if (files.length === 0) problems.push("The finding has no test file.");
  if (files.length > most) problems.push(`A finding may add at most ${most} test files.`);
  for (const file of files) {
    const clean = path.posix.normalize(file.path.replace(/\\/g, "/")).replace(/^\.\//, "");
    if (clean !== file.path.replace(/^\.\//, "") || clean.startsWith("../") || path.posix.isAbsolute(clean))
      problems.push(`${file.path} is not a plain repository-relative path.`);
    else if (!testDirs.some((test) => clean.startsWith(`${test}/`)))
      problems.push(`${file.path} is outside the test folders (${testDirs.join(", ")}).`);
    else {
      const link = symlinkOnPath(dir, clean);
      if (link !== undefined) problems.push(`${file.path} goes through the symbolic link ${link}.`);
      else if (lstatOrNull(path.join(dir, clean)) !== null) problems.push(`${file.path} already exists; reproducers must be new files.`);
    }
    if (file.content.length > 64 * 1024) problems.push(`${file.path} is larger than 64 KB.`);
  }
  return problems;
}

const lstatOrNull = (file: string) => {
  try {
    return lstatSync(file);
  } catch {
    return null;
  }
};

/** The first existing folder on `file`'s way inside `dir` that is a symbolic link, if any. */
function symlinkOnPath(dir: string, file: string): string | undefined {
  const parts = file.split("/").slice(0, -1);
  for (let depth = 1; depth <= parts.length; depth++) {
    const prefix = parts.slice(0, depth).join("/");
    const stat = lstatOrNull(path.join(dir, prefix));
    if (stat === null) return undefined;
    if (stat.isSymbolicLink()) return prefix;
  }
  return undefined;
}

/** Writes new files only, and only inside `dir`. Call reproducerProblems first. */
async function writeFiles(dir: string, files: readonly ReproFile[]): Promise<string[]> {
  const root = await realpath(dir);
  const written: string[] = [];
  for (const file of files) {
    const clean = path.posix.normalize(file.path.replace(/^\.\//, ""));
    const target = path.join(dir, clean);
    await mkdir(path.dirname(target), { recursive: true });
    const parent = await realpath(path.dirname(target));
    if (parent !== root && !parent.startsWith(`${root}${path.sep}`)) throw new Error(`${file.path} leads outside the checkout.`);
    await writeFile(target, file.content, { flag: "wx" });
    written.push(clean);
  }
  return written;
}

export type RefereeResult = {
  verdict: "reproduced" | "passes" | "broken" | "invalid";
  exitCode: number | null;
  problems: string[];
  failed: string[];
  tail: string;
};

/** Does the hunter's test fail on `base`? Only a test that fails cleanly counts as proof. */
export async function referee(repo: RepoConfig, base: string, files: readonly ReproFile[]): Promise<RefereeResult> {
  return withCheckout(repo.project, base, async (dir) => {
    const problems = reproducerProblems(files, repo.testDirs, dir);
    if (problems.length > 0) return { verdict: "invalid", exitCode: null, problems, failed: [], tail: "" };
    const written = await writeFiles(dir, files);
    const run = await runTests(repo.test, dir, written);
    // Proof is a test that fails on an assertion. A test that only errors (a missing fixture, a
    // wrong import) proves nothing about the code.
    if (run.verdict === "failed" && run.failed.length === 0)
      return { verdict: "broken", exitCode: run.exitCode, problems: [`Only setup errors, no failing assertion: ${run.errored.join(", ")}.`], failed: [], tail: run.tail };
    const verdict = run.verdict === "failed" ? "reproduced" : run.verdict === "passed" ? "passes" : "broken";
    return { verdict, exitCode: run.exitCode, problems: [], failed: run.failed, tail: run.tail };
  });
}

export type ReproCommit =
  | { verdict: "reproduced"; commit: string; base: string; tail: string; failed: string[] }
  | { verdict: "passes" | "broken" | "invalid"; base: string; tail: string; problems: string[] };

/**
 * Fetches the newest `branch` and commits the reproducer on top of it, if it still fails there.
 * The commit gets a private ref so git never collects it.
 */
export async function commitReproducer(repo: RepoConfig, files: readonly ReproFile[], message: string, ref: string): Promise<ReproCommit> {
  const base = await fetchBranch(repo);
  return withCheckout(repo.project, base, async (dir): Promise<ReproCommit> => {
    // Up to 9 files: one bug can carry the tests of every hunter who proved it.
    const problems = reproducerProblems(files, repo.testDirs, dir, 9);
    if (problems.length > 0) return { verdict: "invalid", base, tail: "", problems };
    const written = await writeFiles(dir, files);
    const run = await runTests(repo.test, dir, written);
    if (run.verdict !== "failed" || run.failed.length === 0) return { verdict: run.verdict === "passed" ? "passes" : "broken", base, tail: run.tail, problems: [] };
    await git(dir, ["add", "--", ...written]);
    // No hooks and no signing: either could wait for a person (a pinentry window) on this machine.
    await git(dir, ["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", message]);
    const commit = await git(dir, ["rev-parse", "HEAD"]);
    await git(repo.project, ["update-ref", ref, commit]);
    return { verdict: "reproduced", commit, base, tail: run.tail, failed: run.failed };
  });
}

/** The tests that already fail on `commit`, so a fix is only blamed for new failures. */
export async function suiteBaseline(repo: RepoConfig, commit: string): Promise<{ verdict: TestRun["verdict"]; failed: string[]; tail: string }> {
  return withCheckout(repo.project, commit, async (dir) => {
    const run = await runTests(repo.test, dir, []);
    return { verdict: run.verdict, failed: [...run.failed, ...run.errored], tail: run.tail };
  });
}

export type FixCheck = {
  ok: boolean;
  commit: string;
  problems: string[];
  reproducerTail: string;
  suiteTail: string;
  newFailures: string[];
};

/** Does `file` fall under one of the protected paths ("dir/" prefixes, or bare file names anywhere)? */
export const isProtected = (file: string, patterns: string[]) =>
  patterns.some((pattern) => (pattern.endsWith("/") ? file.startsWith(pattern) : file === pattern || file.endsWith(`/${pattern}`)));

/**
 * Checks a fixer's commit before anything is pushed. Every commit on the way counts, not just the
 * end result, because the push carries all of them:
 * - it builds on the reproducer commit, and in a revision on the commit already pushed;
 * - no commit touches the reproducer, a protected path (.github/, test configuration), or an
 *   existing file in the test folders (new test files are fine);
 * - merges only bring in the upstream branch;
 * - the reproducer passes (by name, when the config can see passed tests), and no test that passed
 *   before fails now.
 */
export async function verifyFix(
  repo: RepoConfig,
  check: { reproCommit: string; commit: string; files: string[]; baseline: string[]; reproIds?: string[]; pushed?: string },
): Promise<FixCheck> {
  const problems: string[] = [];
  const result = (commit: string, extra: Partial<FixCheck> = {}): FixCheck => ({
    ok: problems.length === 0,
    commit,
    problems,
    reproducerTail: "",
    suiteTail: "",
    newFailures: [],
    ...extra,
  });
  const given = check.commit.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(given)) {
    problems.push(`"${given}" is not a commit id. Return the full output of \`git rev-parse HEAD\`.`);
    return result(given);
  }
  const resolved = await io.exec("git", ["-C", repo.project, "rev-parse", "--verify", "--quiet", `${given}^{commit}`]);
  if (resolved.code !== 0) {
    problems.push(`Commit ${given} does not exist in the repository. Commit your work in your checkout first.`);
    return result(given);
  }
  const commit = resolved.stdout.trim();
  const short = (sha: string) => sha.slice(0, 12);
  if (!(await gitOk(repo.project, ["merge-base", "--is-ancestor", check.reproCommit, commit]))) {
    problems.push(`Commit ${short(commit)} does not build on the reproducer commit ${short(check.reproCommit)}. Add commits on top of it; never rebase, amend or reset.`);
    return result(commit);
  }
  if (check.pushed !== undefined && !(await gitOk(repo.project, ["merge-base", "--is-ancestor", check.pushed, commit]))) {
    problems.push(`Commit ${short(commit)} does not build on ${short(check.pushed)}, which is already pushed. Add commits on top of it; never rebase, amend or reset.`);
    return result(commit);
  }
  const changed = (await git(repo.project, ["diff", "--no-renames", "--name-only", "-z", check.reproCommit, commit])).split("\0").filter(Boolean);
  if (changed.length === 0) problems.push("The commit changes nothing compared with the reproducer commit.");
  for (const file of changed.filter((path) => check.files.includes(path))) problems.push(`The result changes the reproducer test ${file}. Fix the library code instead.`);

  const upstream = `${repo.remote}/${repo.branch}`;
  await fetchBranch(repo);
  /** The rules for one changed path; `where` says which commit or diff changed it. */
  const judge = (where: string, status: string, file: string, reproducerMayBeAdded: boolean) => {
    if (check.files.includes(file)) {
      if (!(reproducerMayBeAdded && status.startsWith("A"))) problems.push(`${where} changes the reproducer test ${file}. Fix the library code instead.`);
    } else if (isProtected(file, repo.protectedPaths))
      problems.push(`${where} touches ${file}, which fixers may not change (${repo.protectedPaths.join(", ")}), even if a later commit undoes it.`);
    else if (!status.startsWith("A") && repo.testDirs.some((dir) => file.startsWith(`${dir}/`)))
      problems.push(`${where} changes the existing test file ${file}. Add new tests instead; if an existing test asserts the old behavior, return "blocked" and say so.`);
  };
  /** `--name-status -z` output (no renames): status and path alternate, NUL-separated, never quoted. */
  const statusLines = (text: string) => {
    const parts = text.split("\0").filter((part) => part !== "");
    const changes: { status: string; paths: string[] }[] = [];
    for (let index = 0; index + 1 < parts.length; index += 2) changes.push({ status: parts[index], paths: [parts[index + 1]] });
    return changes;
  };
  const rawGit = async (args: string[]) => {
    const run = await io.exec("git", ["-C", repo.project, ...args]);
    if (run.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${run.stderr.trim().slice(0, 500)}`);
    return run.stdout;
  };
  const chain = (await git(repo.project, ["rev-list", "--first-parent", "--parents", `${check.reproCommit}..${commit}`])).split("\n").filter(Boolean);
  let merges = 0;
  for (const line of chain) {
    const [sha, ...parents] = line.split(" ");
    if (parents.length > 1) {
      merges++;
      for (const merged of parents.slice(1))
        if (!(await gitOk(repo.project, ["merge-base", "--is-ancestor", merged, upstream])))
          problems.push(`Merge ${short(sha)} brings in ${short(merged)}, which is not on ${upstream}. Only merge ${upstream}.`);
      // What the merge itself made: files that match none of its parents (conflict resolutions).
      for (const file of (await rawGit(["diff-tree", "--cc", "--no-commit-id", "--name-only", "-z", "-r", sha])).split("\0").filter(Boolean))
        judge(`Merge ${short(sha)}`, "M", file, false);
      continue;
    }
    for (const change of statusLines(await rawGit(["diff-tree", "--no-commit-id", "--no-renames", "--name-status", "-z", "-r", sha])))
      for (const file of change.paths) judge(`Commit ${short(sha)}`, change.status, file, false);
  }
  // What the pull request will show: the branch against the upstream commit it now builds on.
  const prBase = await git(repo.project, ["merge-base", commit, upstream]);
  for (const change of statusLines(await rawGit(["diff", "--no-renames", "--name-status", "-z", prBase, commit])))
    for (const file of change.paths) judge("The pull request", change.status, file, true);
  if (problems.length > 0) return result(commit);

  // After a merge, failures that came in with the upstream branch are not the fixer's.
  let baseline = check.baseline;
  if (merges > 0) {
    const upstreamRun = await withCheckout(repo.project, prBase, (dir) => runTests(repo.test, dir, []));
    if (upstreamRun.verdict === "broken") {
      problems.push(`The test suite of ${upstream} (${short(prBase)}) does not run to a clear result, so the merge cannot be verified.`);
      return result(commit, { suiteTail: upstreamRun.tail });
    }
    baseline = [...new Set([...baseline, ...upstreamRun.failed, ...upstreamRun.errored])];
  }

  return withCheckout(repo.project, commit, async (dir) => {
    const reproducer = await runTests(repo.test, dir, check.files);
    if (reproducer.verdict !== "passed") problems.push(`The reproducer still ${reproducer.verdict === "broken" ? "cannot run" : "fails"} (exit ${reproducer.exitCode}).`);
    else if (repo.test.passedPattern !== "" && check.reproIds !== undefined) {
      const missing = check.reproIds.filter((id) => !reproducer.passed.includes(id));
      if (missing.length > 0) problems.push(`The reproducer exits cleanly, but these of its tests did not pass by name (skipped or not collected?): ${missing.join(", ")}.`);
    }
    const suite = await runTests(repo.test, dir, []);
    const newFailures = [...suite.failed, ...suite.errored].filter((id) => !baseline.includes(id));
    if (suite.verdict === "broken") problems.push(`The test suite did not run to a clear result (exit ${suite.exitCode}); see its output.`);
    else if (newFailures.length > 0) problems.push(`These tests passed before and fail now: ${newFailures.slice(0, 20).join(", ")}.`);
    return result(commit, { reproducerTail: reproducer.tail, suiteTail: suite.tail, newFailures });
  });
}

/**
 * Pushes a verified commit to `branch` on the remote, only as a fast-forward. If the remote branch
 * moved in a way the commit does not build on (someone pushed, GitHub's "Update branch", a branch
 * left from earlier), nothing is pushed and the reason comes back.
 */
export async function pushCommit(repo: RepoConfig, commit: string, branch: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const listed = await git(repo.project, ["ls-remote", repo.remote, `refs/heads/${branch}`]);
  const remote = listed.split(/\s+/)[0] ?? "";
  if (remote !== "" && remote !== commit) {
    if (!(await gitOk(repo.project, ["cat-file", "-e", `${remote}^{commit}`]))) await git(repo.project, ["fetch", "--quiet", repo.remote, `refs/heads/${branch}`]);
    if (!(await gitOk(repo.project, ["merge-base", "--is-ancestor", remote, commit])))
      return { ok: false, reason: `${branch} on ${repo.remote} is at ${remote.slice(0, 12)}, and ${commit.slice(0, 12)} does not build on it (someone pushed to it, or GitHub updated it).` };
  }
  await git(repo.project, ["push", "--quiet", repo.remote, `${commit}:refs/heads/${branch}`]);
  return { ok: true };
}

/** Opens the pull request with gh, or returns the one that is already open for `head`. */
export async function openPullRequest(repo: RepoConfig, head: string, title: string, body: string): Promise<{ url: string; number: number }> {
  const parse = (url: string) => {
    const match = /\/pull\/(\d+)/.exec(url);
    if (match === null) throw new Error(`gh did not give a pull request address: ${url.slice(0, 300)}`);
    return { url, number: Number(match[1]) };
  };
  const existing = await io.exec("gh", ["pr", "list", "--repo", repo.github, "--head", head, "--state", "open", "--json", "url", "--jq", ".[0].url // \"\""], { cwd: repo.project });
  if (existing.code === 0 && existing.stdout.trim() !== "") return parse(existing.stdout.trim());
  const created = await io.exec(
    "gh",
    ["pr", "create", "--repo", repo.github, "--base", repo.branch, "--head", head, "--title", title, "--body-file", "-"],
    { cwd: repo.project, input: body },
  );
  if (created.code !== 0) throw new Error(`gh pr create failed: ${(created.stderr || created.stdout).trim().slice(0, 800)}`);
  return parse(created.stdout.trim().split("\n").pop() ?? "");
}

// ---------------------------------------------------------------------------------------------
// The fleet's memory (T3's store, shared by all runs)
// ---------------------------------------------------------------------------------------------

export type Coverage = Record<string, { at: number; by: string; base: string }>;
export type Score = { rounds: number; proposed: number; reproduced: number; confirmed: number; filed: number; fixed: number; merged: number; rejected: number };
export type Lesson = { at: number; issue: string; title: string; reason: string };
export type RegistryEntry = {
  id: string;
  title: string;
  path: string;
  symbol: string;
  finder: string;
  status: string;
  issue: string | null;
  at: number;
  reason: string;
};

const key = (repo: string, ...parts: string[]) => ["maintainerd", repo, ...parts].join("/");
const entry = (name: string) => T3.store.entry(name, Schema.Json);
const getOr = <A>(name: string, fallback: A) =>
  Effect.map(entry(name).get, (found: any) => (Option.isSome(found) ? (found.value as A) : fallback));
const change = <A>(name: string, fallback: A, update: (current: A) => A) =>
  entry(name).update((found: any) => update(Option.isSome(found) ? (found.value as A) : fallback));

const emptyScore = (): Score => ({ rounds: 0, proposed: 0, reproduced: 0, confirmed: 0, filed: 0, fixed: 0, merged: 0, rejected: 0 });

/** Findings that are settled: filed, fixed, or judged by the owner or the skeptic as a duplicate. */
export const DECIDED = ["filed", "fix-open", "merged", "closed", "not-a-bug", "fixed-elsewhere", "duplicate", "filed-without-fix-run", "corroborated"];
/** Findings a peer argued against. A hunter may report one again with new evidence. */
export const DISPUTED = ["refuted", "passes"];
/** Outcomes that say nothing about the bug (a tool or agent failed), so they are not remembered. */
export const TRANSIENT = ["referee-failed", "skeptic-failed", "publish-failed"];

const bumpScores = (repo: string, updates: Record<string, Partial<Score>>) =>
  change<Record<string, Score>>(key(repo, "scores"), {}, (scores) => {
    const next = { ...scores };
    for (const [hunter, delta] of Object.entries(updates)) {
      const score = { ...emptyScore(), ...next[hunter] };
      for (const [field, amount] of Object.entries(delta)) score[field as keyof Score] += amount ?? 0;
      next[hunter] = score;
    }
    return next;
  });

const recordFinding = (repo: string, found: RegistryEntry) => entry(key(repo, "finding", found.id)).set(found);

/** Updates a finding the registry knows; one it does not know stays unknown. */
const markFinding = (repo: string, id: string, status: string, extra: Partial<RegistryEntry> = {}) =>
  entry(key(repo, "finding", id))
    .update((found: any) => (Option.isSome(found) && isObject(found.value) ? { ...found.value, ...extra, status, at: Date.now() } : undefined))
    .pipe(Effect.asVoid);

const addLesson = (repo: string, lesson: Lesson) =>
  change<Lesson[]>(key(repo, "lessons"), [], (lessons) => [lesson, ...lessons].slice(0, 25));

// ---------------------------------------------------------------------------------------------
// Choosing lenses and skeptics
// ---------------------------------------------------------------------------------------------

/** Each round every hunter gets a different lens, and the lenses rotate, so no one keeps a role. */
export function assignLenses(hunters: string[], round: number, lenses: string[]): Record<string, string> {
  return Object.fromEntries(hunters.map((hunter, index) => [hunter, lenses[(index + round) % lenses.length]]));
}

const hashOf = (text: string) => [...text].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 7);

/** A skeptic from another model family than the finder (parseConfig guarantees one), picked the same way on every replay. */
export function pickSkeptic(config: FleetConfig, finderModel: string, salt: string): string {
  const family = config.models[finderModel]?.family;
  const others = config.skeptics.filter((candidate) => config.models[candidate]?.family !== family);
  if (others.length === 0) throw new Error(`No skeptic from another family than ${finderModel}.`);
  return others[hashOf(salt) % others.length];
}

const ago = (now: number, at: number) => {
  const hours = (now - at) / 3_600_000;
  if (hours < 1) return "under an hour ago";
  if (hours < 48) return `${Math.round(hours)} hours ago`;
  return `${Math.round(hours / 24)} days ago`;
};

const CODE_FILE = /\.(py|pyi|ts|tsx|js|jsx|mjs|cjs|rs|go|java|kt|kts|cs|c|cc|cpp|h|hpp|rb|php|swift|lua|gd|zig|scala|ex|exs|hs|ml|sh)$/;

/** Source files that have waited longest for a look, changed files first. */
export function staleFiles(files: string[], changed: string[], coverage: Coverage, testDirs: string[], now: number, limit = 30): string[] {
  const isTest = (file: string) => testDirs.some((dir) => file.startsWith(`${dir}/`));
  return files
    .filter((file) => CODE_FILE.test(file) && !isTest(file))
    .map((file) => ({ file, changed: changed.includes(file), at: coverage[file]?.at ?? 0 }))
    .sort((a, b) => Number(b.changed) - Number(a.changed) || a.at - b.at || a.file.localeCompare(b.file))
    .slice(0, limit)
    .map(({ file, at }) => {
      const seen = coverage[file];
      return seen === undefined ? `${file} (never inspected)` : `${file} (inspected ${ago(now, at)} by ${seen.by})`;
    });
}

// ---------------------------------------------------------------------------------------------
// Briefs: what each agent is told
// ---------------------------------------------------------------------------------------------

const commandText = (test: TestConfig) =>
  [...Object.entries(test.env).map(([name, value]) => `${name}=${value}`), ...test.command].join(" ");

const bullets = (items: string[], empty: string) => (items.length === 0 ? empty : items.map((item) => `- ${item}`).join("\n"));

const fenceLanguage = (file: string) =>
  ({ py: "python", ts: "ts", tsx: "tsx", js: "js", mjs: "js", rs: "rust", go: "go", rb: "ruby", java: "java", cs: "csharp", gd: "gdscript", lua: "lua", sh: "sh" })[
    file.split(".").pop() ?? ""
  ] ?? "";

/** A code fence longer than any backtick run inside, so the body can never close it early. */
const fence = (body: string, language = "") => {
  const longest = Math.max(0, ...[...body.matchAll(/`+/g)].map((run) => run[0].length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}${language}\n${body}\n${ticks}`;
};

/** Model-written prose must not @mention anyone on GitHub. */
export const noMentions = (text: string) => text.replace(/@(?=[A-Za-z0-9-])/g, "@​");

export type HuntContext = {
  repo: RepoConfig;
  base: string;
  round: number;
  hunterCount: number;
  changed: string[];
  stale: string[];
  known: string[];
  disputed: string[];
  lessons: Lesson[];
  maxFindings: number;
  minutes: number;
};

export function hunterBrief(name: string, lens: string, ctx: HuntContext): string {
  const { repo } = ctx;
  return `You are **${name}**, one of ${ctx.hunterCount} independent bug hunters in the maintainerd fleet. The others run on different models, so think for yourself.

Repository: ${repo.github}, checked out in your current directory at commit ${ctx.base.slice(0, 12)} (${repo.remote}/${repo.branch}). This checkout is yours alone. Round ${ctx.round}.

## Goal
Find real bugs: places where the code does something its docs, docstrings, type hints, names, error messages or existing tests say it should not do, in a way a user of this project would hit. Prove each one with a test that fails now.

Finding nothing is a fine result. A false alarm costs the owner more than a missed bug, so report only what you have proven.

## Depth over speed
You have up to ${ctx.minutes} minutes; use them. Read a module, its docs and its tests before judging it, and try several inputs, not one. Do not stop at the first plausible issue. Before you submit, argue against each finding: is this behavior documented or clearly intended? Would the maintainers call it a bug, or a design choice? One proven, important bug beats three shallow ones.

## Your lens this round
${lens}
It is a suggestion that spreads the fleet out, not a fence: follow any strong lead.

## Where the fleet has looked
Changed since the last round (fresh code is where bugs hide):
${bullets(ctx.changed.slice(0, 40), "- nothing new")}

Source files that have waited longest for a look:
${bullets(ctx.stale, "- (no coverage data yet)")}

## Already known (do not report these again)
${bullets(ctx.known, "- nothing yet")}

## Examined before and argued against by a peer (report again only with new evidence)
${bullets(ctx.disputed, "- nothing yet")}

## The owner's past decisions
${ctx.lessons.length === 0 ? "- none yet" : ctx.lessons.map((lesson) => `- Rejected "${lesson.title}": ${lesson.reason}`).join("\n")}
Do not report the same kind of thing again.

## How to prove a bug
1. Read the code and the docs around it. Decide what the correct behavior is and where that is written down.
2. Write one new test file per bug inside ${repo.testDirs.join(" or ")}, named like \`${repo.reproducerExample}\`, in the style of the existing tests. Do not edit existing files.
3. Run it from the repository root: \`${commandText(repo.test)} <your test file>\`
4. It must fail, and fail on an assertion about the bug: not on an import error, a typo or a wrong fixture. Read the failure output to be sure.
5. Write the test so it passes once the bug is fixed.

## Rules
- Do not commit, push, open issues or pull requests, or change existing files. Only add your test files. The controller re-runs your tests in a clean checkout and files the issues.
- Not bugs: style, performance, missing features, refactoring wishes, "could be clearer", and behavior the project documents as intended.
- At most ${ctx.maxFindings} bugs, the most serious first.
- When you are done, return the structured result: a short summary of what you looked at, every file you read (repository-relative paths), and your findings, each with the full content of its test file.`;
}

export type Candidate = {
  id: string;
  hunter: string;
  model: string;
  lens: string;
  /** Other hunters who proved a bug in the same place in the same round. */
  also?: { hunter: string; model: string }[];
  title: string;
  problem: string;
  expected: string;
  evidence: string;
  path: string;
  symbol: string;
  severity: string;
  files: ReproFile[];
  fixIdea: string;
};

export function skepticBrief(candidate: Candidate, refereeTail: string, ctx: HuntContext, finderLabel: string, peers: string[] = []): string {
  const { repo } = ctx;
  return `You are the skeptic. Another model in the maintainerd fleet (${candidate.hunter}, ${finderLabel}) claims a bug in ${repo.github}. Your checkout is at the same commit, ${ctx.base.slice(0, 12)}. Your job is to find out whether the claim is wrong. Its test fails, but a failing test can still be a wrong test.${peers.length > 0 ? ` (${peers.join(", ")} also proved a bug in the same place this round, independently. That is a hint, not proof.)` : ""}

## The claim
Title: ${candidate.title}
What goes wrong: ${candidate.problem}
Expected: ${candidate.expected}
Evidence: ${candidate.evidence}
Location: ${candidate.path} (${candidate.symbol})

## The test
${candidate.files.map((file) => `\`${file.path}\`:\n${fence(file.content, fenceLanguage(file.path))}`).join("\n\n")}

The controller ran it in a clean checkout and it failed:
${fence(refereeTail)}

## Check
1. Is the expected behavior really what the project intends? Look in the docs, docstrings, type hints, README and existing tests. If the project documents the current behavior as intended, refute.
2. Does the test fail because of the claimed bug, or because of a mistake in the test (wrong API use, wrong setup, wrong assumption)? To run it yourself, save it at the same path, run \`${commandText(repo.test)} <path>\`, and delete it again.
3. Is it a duplicate of one of these known issues?
${bullets(ctx.known, "- none known")}
4. Would a real user of this project ever hit it?

## Rules
Do not change, commit or push anything. Return the structured result:
- verdict: confirmed (a real, new bug), refuted (not a bug, or the test is wrong) or duplicate
- reason: two to five sentences a maintainer can check
- duplicateOf: the known issue's key such as #12, or an empty string
- severity: high, medium or low
- title: a clear issue title (improve the claim's title if it helps)`;
}

export type BugPayload = {
  repo: string;
  issue: { number: number; url: string; title: string };
  finding: Candidate & { skeptic: string; skepticReason: string };
  base: string;
};

export function fixerBrief(bug: BugPayload, repo: RepoConfig, reproCommit: string): string {
  const files = bug.finding.files.map((file) => file.path);
  return `Fix issue #${bug.issue.number} in ${repo.github}: "${bug.issue.title}" (${bug.issue.url}).

Your checkout is at commit ${reproCommit.slice(0, 12)}. That commit adds a failing reproducer test:
${bullets(files.map((file) => `\`${file}\``), "")}
It fails now and must pass after your fix.

## The bug
${bug.finding.problem}

Expected: ${bug.finding.expected}

Evidence: ${bug.finding.evidence}

Fix idea from the hunter (it may be wrong): ${bug.finding.fixIdea}

## Do
1. Find the root cause and fix it in the library code with the smallest correct change. Match the project's style.
2. Do not edit or delete the reproducer test or any existing file in ${repo.testDirs.join(", ")}, and do not touch ${repo.protectedPaths.join(", ")}. You may add new test files. If an existing test asserts the old behavior, stop and return status "blocked" naming that test.
3. Run the reproducer: \`${commandText(repo.test)} ${files.join(" ")}\`. Run the tests of the modules you touched. The full suite is \`${commandText(repo.test)}\`.
4. Commit your work in this checkout with a message like \`fix: <what> (#${bug.issue.number})\`. Several commits are fine. Every commit gets pushed, not just the last one, so none may break the rules above. Never touch the reproducer commit itself.
5. Do not push, open a pull request, or edit anything under .github/. The controller verifies your commit and opens the pull request.

If the bug cannot be fixed without a design decision from the owner, do not guess: return status "blocked" with the question.

Return the structured result: status, the full SHA of your last commit (\`git rev-parse HEAD\`), a short summary of the cause and the fix (it goes into the pull request), and blockedReason (empty unless blocked).`;
}

/**
 * Sends the referee's reasons back. Commits after `floor` were never pushed, so the fixer may
 * rewrite them; `floor` itself (the reproducer commit, or what is already pushed) stays.
 */
export function retryBrief(check: FixCheck, floor: string): string {
  return `The controller checked commit ${check.commit.slice(0, 12)} in a clean checkout and rejected it:
${bullets(check.problems, "")}
${check.reproducerTail ? `\nReproducer output:\n${fence(check.reproducerTail)}` : ""}${check.suiteTail ? `\nSuite output:\n${fence(check.suiteTail)}` : ""}

Fix this in the same checkout. Every commit after ${floor.slice(0, 12)} gets pushed, so a bad commit must go, not just be undone later: nothing after ${floor.slice(0, 12)} is pushed yet, so you may rewrite those commits (for example \`git reset --soft ${floor}\` and commit again). Never change ${floor.slice(0, 12)} or anything before it. Return the structured result again with your new last commit.`;
}

export function revisionBrief(pr: { url: string }, standing: { checks: string; mergeability: string }, repo: RepoConfig): string {
  return `The pull request ${pr.url} is blocked: its checks are ${standing.checks} and its mergeability is ${standing.mergeability}.

Find out what is wrong: \`gh pr checks ${pr.url}\` and \`gh pr view ${pr.url} --comments\` (a readiness-review comment lists blocking P0/P1 findings).

Fix it in the same checkout with new commits on top of what is pushed. If the branch conflicts with ${repo.branch}, merge it in: \`git fetch ${repo.remote} && git merge ${repo.remote}/${repo.branch}\`. Never rewrite pushed commits (no rebase, amend or reset below the pushed head). Do not push: the controller verifies your commit and pushes it.

Return the structured result again with your new last commit.`;
}

// ---------------------------------------------------------------------------------------------
// What goes onto GitHub
// ---------------------------------------------------------------------------------------------

const cut = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}\n[… cut]` : text);

/** The hidden marker that ties an issue to its finding, so a repeated step finds the issue again. */
export const findingMarker = (id: string) => `<!-- maintainerd finding=${id} `;

export function issueBody(candidate: Candidate, ctx: { base: string }, proof: string, skeptic: { name: string; label: string; reason: string }, finderLabel: string): string {
  return `${findingMarker(candidate.id)}base=${ctx.base} -->
> [!NOTE]
> 🤖 The account owner's maintainerd fleet found this bug. ${finderLabel} reported it and ${skeptic.label} double-checked it.

## What goes wrong
${noMentions(candidate.problem)}

## Expected
${noMentions(candidate.expected)}

## Evidence
${noMentions(candidate.evidence)}

## Proof
${candidate.files.map((file) => `\`${file.path}\` fails on \`${ctx.base.slice(0, 12)}\`:\n\n${fence(cut(file.content, 20_000), fenceLanguage(file.path))}`).join("\n\n")}

<details><summary>Test output</summary>

${fence(cut(proof, 6000))}

</details>

## Fix idea
${noMentions(candidate.fixIdea || "None given.")}

<sub>Found by ${candidate.hunter} (${finderLabel}) with the lens “${candidate.lens}”.${(candidate.also ?? []).length > 0 ? ` Also found independently by ${(candidate.also ?? []).map((other) => other.hunter).join(", ")}.` : ""} Skeptic ${skeptic.name} (${skeptic.label}): ${noMentions(skeptic.reason)}</sub>
`;
}

export function prBody(
  bug: BugPayload,
  info: { reproCommit: string; commit: string; base: string; summary: string; approved: boolean },
  labels: { finder: string; skeptic: string; fixer: string },
): string {
  const files = bug.finding.files.map((file) => `\`${file.path}\``).join(", ");
  const first = info.approved
    ? "The account owner approved this fix after their maintainerd fleet found the bug."
    : "The account owner's maintainerd fleet found this bug.";
  return `> [!NOTE]
> 🤖 ${first} ${labels.fixer} fixed it and wrote this up.

Fixes #${bug.issue.number}

## What was wrong
${noMentions(bug.finding.problem)}

## The fix
${noMentions(info.summary)}

## Proof
- \`${info.reproCommit.slice(0, 12)}\` adds the reproducer ${files}, which fails on \`${info.base.slice(0, 12)}\`.
- \`${info.commit.slice(0, 12)}\` makes it pass with no new failures in the full suite, checked by the maintainerd controller in a clean checkout.

## Who did what
| Step | Who |
| --- | --- |
| Found it | ${bug.finding.hunter} (${labels.finder})${(bug.finding.also ?? []).length > 0 ? `, independently also ${(bug.finding.also ?? []).map((other) => other.hunter).join(", ")}` : ""} |
| Double-checked it | ${bug.finding.skeptic} (${labels.skeptic}) |
| Fixed it | ${labels.fixer} |
| Approved the fix | ${info.approved ? "the account owner" : "auto-fix is on for this repository"} |
`;
}

// ---------------------------------------------------------------------------------------------
// Result shapes the agents return
// ---------------------------------------------------------------------------------------------

const Severity = Schema.Literals(["high", "medium", "low"]);

const FindingSchema = Schema.Struct({
  title: Schema.String,
  problem: Schema.String,
  expected: Schema.String,
  evidence: Schema.String,
  path: Schema.String,
  symbol: Schema.String,
  severity: Severity,
  files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
  fixIdea: Schema.String,
});

export const HuntReport = Schema.Struct({
  summary: Schema.String,
  inspected: Schema.Array(Schema.String),
  findings: Schema.Array(FindingSchema),
});

export const Verdict = Schema.Struct({
  verdict: Schema.Literals(["confirmed", "refuted", "duplicate"]),
  reason: Schema.String,
  duplicateOf: Schema.String,
  severity: Severity,
  title: Schema.String,
});

export const FixReport = Schema.Struct({
  status: Schema.Literals(["fixed", "blocked"]),
  commit: Schema.String,
  summary: Schema.String,
  blockedReason: Schema.String,
});

type HuntReportValue = { summary: string; inspected: string[]; findings: Omit<Candidate, "id" | "hunter" | "model" | "lens">[] };
type VerdictValue = { verdict: "confirmed" | "refuted" | "duplicate"; reason: string; duplicateOf: string; severity: string; title: string };
type FixReportValue = { status: "fixed" | "blocked"; commit: string; summary: string; blockedReason: string };
type AgentTry<A> = { outcome: "done"; value: A; thread: { threadId: string } } | { outcome: "failed"; reason: string; thread?: { threadId: string } };
type Verified = { ok: true; check: FixCheck } | { ok: false; check: FixCheck } | { ok: false; blocked: string };

/** The issue number from its address (…/issues/12), or from the tracker's key. */
export function issueNumber(url: string, key: string): number {
  const fromUrl = /\/issues\/(\d+)/.exec(url)?.[1];
  const number = Number(fromUrl ?? key.replace(/^.*#/, ""));
  if (!Number.isInteger(number) || number <= 0) throw new Error(`Cannot read an issue number from ${url} (key ${key}).`);
  return number;
}

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));
/** A promise as an Effect whose failure is the error's message. */
const promise = <A>(work: () => Promise<A>) => Effect.tryPromise({ try: work, catch: toError });
const sync = <A>(work: () => A) => Effect.try({ try: work, catch: toError });
/** Effect.all over T3's untyped effects; the caller names the result type. */
const all = (effects: readonly unknown[], concurrency: number | "unbounded"): any => Effect.all(effects as any, { concurrency });

// ---------------------------------------------------------------------------------------------
// maintainerd-bug: from a confirmed bug to a merged fix
// ---------------------------------------------------------------------------------------------

const BugPayloadSchema = Schema.Struct({
  repo: Schema.String,
  issue: Schema.Struct({ number: Schema.Number, url: Schema.String, title: Schema.String }),
  finding: Schema.Json,
  base: Schema.String,
});

const closeIssue = (project: string, url: string, comment: string, notPlanned: boolean) =>
  Effect.gen(function* () {
    yield* T3.issues.comment({ project, url }, comment);
    const detail: any = yield* T3.issues.read({ project, url });
    const closed = (detail.states as { category: string; name: string; closeReason?: string }[]).filter((state) => state.category === "closed");
    const wanted = closed.find((state) => (notPlanned ? /not.?planned/i : /complet/i).test(`${state.name} ${state.closeReason ?? ""}`)) ?? closed[0];
    if (wanted !== undefined && detail.state?.category !== "closed") yield* T3.issues.setState({ project, url }, wanted.name);
  });

export const bugWorkflow = T3.workflow(
  "maintainerd-bug",
  {
    version: 1,
    payload: BugPayloadSchema,
    asks: { "fix-approval": "Fix this bug?" },
  },
  (bug: BugPayload) =>
    Effect.gen(function* () {
      yield* T3.title(`maintainerd: fix #${bug.issue.number} in ${bug.repo}`);
      const config: FleetConfig = yield* T3.step("config", { returns: Schema.Json }, sync(() => plain(loadConfig())));
      const repo = repoNamed(config, bug.repo);
      const finding = bug.finding;
      const issue = { project: repo.project, url: bug.issue.url };
      const fixer = config.models[config.fixer];
      const label = (model: string) => config.models[model]?.label ?? model;
      let approved = false;

      if (!repo.autoFix) {
        const answer: any = yield* T3.ask("approval", {
          title: `Fix #${bug.issue.number} in ${repo.name}: ${bug.issue.title}?`,
          kind: "fix-approval",
          choices: [
            { value: "Fix it", description: `${fixer.label} fixes it and opens a pull request.` },
            { value: "Not a bug", description: "Closes the issue. The reason teaches the hunters.", requireReason: true },
            { value: "Leave it open", description: "Nothing happens; the issue stays for you." },
          ],
          links: [{ label: `Issue #${bug.issue.number}`, url: bug.issue.url }],
          data: { repo: repo.name, issue: bug.issue.number, finder: finding.hunter, severity: finding.severity },
          timeout: `${config.approvalTimeoutDays} days`,
        });
        if (Option.isNone(answer)) return yield* T3.stop("No answer before the timeout; the issue stays open.");
        const choice = answer.value.choice as string;
        if (choice === "Leave it open") return yield* T3.stop("Left open by the owner.");
        if (choice === "Not a bug") {
          const reason = String(answer.value.reason ?? "").trim();
          yield* T3.step(
            "not-a-bug",
            { returns: Schema.Json },
            Effect.gen(function* () {
              yield* closeIssue(repo.project, bug.issue.url, `The owner marked this as not a bug: ${reason}\n\n<sub>maintainerd will remember this when hunting.</sub>`, true);
              yield* addLesson(repo.name, { at: Date.now(), issue: `#${bug.issue.number}`, title: bug.issue.title, reason });
              yield* markFinding(repo.name, finding.id, "not-a-bug", { reason });
              yield* bumpScores(repo.name, { [finding.hunter]: { rejected: 1 } });
              return null;
            }),
          );
          return yield* T3.stop("Not a bug, says the owner. The issue is closed and the hunters will learn from it.");
        }
        approved = true;
      }

      // Put the reproducer on top of the newest branch. It may have been fixed meanwhile.
      const repro: ReproCommit = yield* T3.step(
        "reproduce",
        { returns: Schema.Json },
        promise(() =>
          commitReproducer(
            repo,
            finding.files,
            `test: reproduce #${bug.issue.number} ${bug.issue.title}\n\nFound-by: ${finding.hunter} (${label(finding.model)})\nConfirmed-by: ${finding.skeptic} (${label(finding.skeptic)})`,
            `refs/maintainerd/issue-${bug.issue.number}`,
          ),
        ).pipe(Effect.map(plain)),
      );
      if (repro.verdict === "passes") {
        yield* T3.step(
          "gone",
          { returns: Schema.Json },
          Effect.gen(function* () {
            yield* closeIssue(repo.project, bug.issue.url, `The reproducer passes on \`${repro.base.slice(0, 12)}\`, so this was fixed in the meantime. Closing.`, false);
            yield* markFinding(repo.name, finding.id, "fixed-elsewhere");
            return null;
          }),
        );
        return yield* T3.stop("Already fixed on the branch; the issue is closed.");
      }
      if (repro.verdict !== "reproduced")
        return yield* T3.stop(`The reproducer no longer runs cleanly on ${repro.base.slice(0, 12)} (${repro.verdict}). Leaving the issue for the owner.`);

      const files = finding.files.map((file) => path.posix.normalize(file.path.replace(/^\.\//, "")));
      const baseline: { verdict: string; failed: string[]; tail: string } = yield* T3.step(
        "baseline",
        { returns: Schema.Json },
        promise(() => suiteBaseline(repo, repro.base)).pipe(Effect.map(plain)),
      );
      if (baseline.verdict === "broken")
        return yield* T3.stop(`The test suite does not run to a clear result on ${repro.base.slice(0, 12)}, so no fix could be verified. Last output:\n${tail(baseline.tail, 15, 1500)}`);

      const fixThread = (name: string, options: object) => T3.agent(name, { returns: FixReport, timeout: `${config.fixerTimeoutMinutes} minutes`, ...options });
      /** At most two fixers work (and run full test suites) at once, across all bug runs. */
      const fixerPlace = (work: unknown): any => T3.within("maintainerd-fixers", { limit: 2 }, work);
      let thread: { threadId: string } = { threadId: "" };
      let report: FixReportValue = { status: "blocked", commit: "", summary: "", blockedReason: "The fixer has not run." };

      /** Asks the fixer for a commit until the referee accepts one, or gives up. */
      const verified = (stage: string, pushedSoFar?: string) =>
        Effect.gen(function* (): Generator<any, Verified, any> {
          for (let attempt = 0; ; attempt++) {
            if (report.status === "blocked") return { ok: false as const, blocked: report.blockedReason };
            const check: FixCheck = yield* T3.step(
              `verify-${stage}-${attempt}`,
              { returns: Schema.Json },
              promise(() =>
                verifyFix(repo, { reproCommit: repro.commit, commit: report.commit, files, baseline: baseline.failed, reproIds: repro.failed, pushed: pushedSoFar }),
              ).pipe(Effect.map(plain)),
            );
            if (check.ok) return { ok: true as const, check };
            if (attempt + 1 >= config.maxFixAttempts) return { ok: false as const, check };
            const again: { value: FixReportValue } = yield* fixThread(`retry-${stage}-${attempt}`, { thread, brief: retryBrief(check, pushedSoFar ?? repro.commit) });
            report = again.value;
          }
        });

      const firstCheck: Verified = yield* fixerPlace(
        Effect.gen(function* () {
          const first: { value: FixReportValue; thread: { threadId: string } } = yield* fixThread("fix", {
            project: repo.project,
            model: modelSelection(fixer),
            title: `maintainerd: fix #${bug.issue.number} ${bug.issue.title}`,
            workspace: { type: "worktree", baseRef: repro.commit, startFromOrigin: false },
            runtimeMode: config.runtimeMode,
            issue,
            brief: fixerBrief(bug, repo, repro.commit),
          });
          thread = first.thread;
          report = first.value;
          return yield* verified("initial");
        }),
      );
      if (!firstCheck.ok) {
        const why = "blocked" in firstCheck
          ? `The fixer needs a decision: ${firstCheck.blocked}`
          : `No fix passed the referee after ${config.maxFixAttempts} tries. Last problems:\n${bullets(firstCheck.check.problems, "")}`;
        yield* T3.step("give-up", { returns: Schema.Json }, Effect.as(T3.issues.comment(issue, `maintainerd could not fix this on its own.\n\n${why}`), null));
        return yield* T3.stop(why);
      }

      const branch = `maintainerd/issue-${bug.issue.number}`;
      let pushed = firstCheck.check.commit;
      const firstPush: { ok: boolean; reason?: string } = yield* T3.step("push", { returns: Schema.Json, retry: { times: 2 } }, promise(() => pushCommit(repo, pushed, branch)));
      if (!firstPush.ok) {
        yield* T3.step("push-refused", { returns: Schema.Json }, Effect.as(T3.issues.comment(issue, `maintainerd has a verified fix but did not push it: ${firstPush.reason}`), null));
        return yield* T3.stop(`Not pushed: ${firstPush.reason}`);
      }
      const pr: { url: string; number: number } = yield* T3.step(
        "pull-request",
        { returns: Schema.Json, retry: { times: 2 } },
        promise(() =>
          openPullRequest(
            repo,
            branch,
            `fix: ${noMentions(bug.issue.title)} (#${bug.issue.number})`,
            prBody(bug, { reproCommit: repro.commit, commit: pushed, base: repro.base, summary: report.summary, approved }, {
              finder: label(finding.model),
              skeptic: label(finding.skeptic),
              fixer: fixer.label,
            }),
          ),
        ),
      );
      yield* T3.step(
        "record-pr",
        { returns: Schema.Json },
        Effect.gen(function* () {
          yield* markFinding(repo.name, finding.id, "fix-open", { reason: pr.url });
          yield* bumpScores(repo.name, { [finding.hunter]: { fixed: 1 } });
          return null;
        }),
      );

      // Watch the pull request until it merges, fixing what CI or the review blocks.
      const watched = { project: repo.project, url: pr.url };
      let revisions = 0;
      for (let look = 0; look < 12; look++) {
        const checks: any = yield* T3.pullRequests.wait(`checks-${look}`, watched, { until: "checks", timeout: "3 hours" });
        const standing: { state: string; checks: string; mergeability: string } | null = Option.isSome(checks) ? (checks as any).value : null;
        if (standing?.state === "merged" || standing?.state === "closed") {
          yield* T3.step(
            "outcome",
            { returns: Schema.Json },
            Effect.gen(function* () {
              yield* markFinding(repo.name, finding.id, standing.state, { reason: pr.url });
              if (standing.state === "merged") yield* bumpScores(repo.name, { [finding.hunter]: { merged: 1 } });
              return null;
            }),
          );
          return { pr: pr.url, state: standing.state, revisions };
        }
        if (standing !== null && (standing.checks === "failing" || standing.mergeability === "conflicting")) {
          if (revisions >= config.maxPrRevisions) return yield* T3.stop(`${pr.url} is still blocked after ${revisions} revisions; it is the owner's now.`);
          revisions++;
          const round = revisions;
          const before = pushed;
          const check: Verified = yield* fixerPlace(
            Effect.gen(function* () {
              const revised: { value: FixReportValue } = yield* fixThread(`revise-${round}`, { thread, brief: revisionBrief(pr, standing, repo) });
              report = revised.value;
              return yield* verified(`revision-${round}`, before);
            }),
          );
          if (!check.ok) return yield* T3.stop(`The revision for ${pr.url} did not pass the referee; it is the owner's now.`);
          pushed = check.check.commit;
          const pushedNow: { ok: boolean; reason?: string } = yield* T3.step(`push-${revisions}`, { returns: Schema.Json, retry: { times: 2 } }, promise(() => pushCommit(repo, pushed, branch)));
          if (!pushedNow.ok) return yield* T3.stop(`${pr.url}: the revision was not pushed. ${pushedNow.reason} The pull request is the owner's now.`);
          continue;
        }
        yield* T3.pullRequests.wait(`merge-${look}`, watched, { until: "merged", timeout: "6 hours" });
      }
      return yield* T3.stop(`${pr.url} is still open after watching for days; it is the owner's now.`);
    }),
);

// ---------------------------------------------------------------------------------------------
// maintainerd-hunt: one round on one repository
// ---------------------------------------------------------------------------------------------

const HuntPayload = Schema.Struct({
  repo: Schema.String,
  dryRun: Schema.optional(Schema.Boolean),
  hunters: Schema.optional(Schema.Array(Schema.String)),
});

type Prepared = {
  config: FleetConfig;
  base: string;
  round: number;
  changed: string[];
  stale: string[];
  known: string[];
  disputed: string[];
  lessons: Lesson[];
};

const prepareHunt = (repoName: string, dryRun: boolean) =>
  Effect.gen(function* () {
    const config = yield* sync(() => loadConfig());
    const repo = repoNamed(config, repoName);
    const lastBase = yield* getOr<string>(key(repo.name, "lastBase"), "");
    const coverage = yield* getOr<Coverage>(key(repo.name, "coverage"), {});
    const lessons = yield* getOr<Lesson[]>(key(repo.name, "lessons"), []);
    const facts = yield* promise(async () => {
      const base = await fetchBranch(repo);
      const files = (await git(repo.project, ["ls-tree", "-r", "--name-only", base])).split("\n").filter(Boolean);
      const changed = lastBase && lastBase !== base && (await gitOk(repo.project, ["merge-base", "--is-ancestor", lastBase, base]))
        ? (await git(repo.project, ["diff", "--name-only", lastBase, base])).split("\n").filter((file) => file && files.includes(file))
        : [];
      return { base, files, changed };
    });
    const registry = yield* T3.store.entries(key(repo.name, "finding", ""), Schema.Json);
    const findings = (registry as { value: RegistryEntry | null }[])
      .flatMap((row) => (isObject(row.value) ? [row.value] : []))
      .sort((a, b) => b.at - a.at);
    const describe = (found: RegistryEntry) => `${found.title} (${found.status}${found.issue ? `, ${found.issue}` : ""}; ${found.path})`;
    const open = yield* T3.issues.list({ project: repo.project, state: "open", limit: 60 }).pipe(Effect.orElseSucceed(() => []));
    const known = [
      ...(open as { displayKey: string; title: string }[]).map((issue) => `${issue.displayKey} ${issue.title} (open issue)`),
      ...findings.filter((found) => DECIDED.includes(found.status)).slice(0, 60).map(describe),
    ];
    const disputed = findings.filter((found) => DISPUTED.includes(found.status)).slice(0, 30).map((found) => `${describe(found)}: ${found.reason.slice(0, 200)}`);
    // A dry run changes no memory: it uses the next round number without taking it.
    const round = dryRun
      ? (yield* getOr<number>(key(repo.name, "round"), 0)) + 1
      : (Option.getOrElse(
          yield* entry(key(repo.name, "round")).update((found: any) => (Option.isSome(found) ? (found.value as number) + 1 : 1)),
          () => 1,
        ) as number);
    return plain({
      config,
      base: facts.base,
      round,
      changed: facts.changed,
      stale: staleFiles(facts.files, facts.changed, coverage, repo.testDirs, Date.now()),
      known,
      disputed,
      lessons: lessons.slice(0, 15),
    } satisfies Prepared);
  });

export const huntWorkflow = T3.workflow(
  "maintainerd-hunt",
  { version: 1, payload: HuntPayload, concurrency: 1 },
  (input: { repo: string; dryRun?: boolean; hunters?: string[] }) =>
    Effect.gen(function* () {
      const dryRun = input.dryRun === true;
      yield* T3.title(`maintainerd: hunt ${input.repo}${dryRun ? " (dry run)" : ""}`);
      const prepared: Prepared = yield* T3.step("prepare", { returns: Schema.Json }, prepareHunt(input.repo, dryRun));
      const { config, base, round } = prepared;
      const repo = repoNamed(config, input.repo);
      const label = (model: string) => config.models[model]?.label ?? model;
      const hunters = input.hunters === undefined ? config.hunters : config.hunters.filter((hunter) => input.hunters?.includes(hunter.name));
      if (hunters.length === 0) return yield* T3.stop("No hunter matches the payload's hunters list.");
      const lenses = assignLenses(hunters.map((hunter) => hunter.name), round, config.lenses);
      const ctx: HuntContext = {
        repo,
        base,
        round,
        hunterCount: hunters.length,
        changed: prepared.changed,
        stale: prepared.stale,
        known: prepared.known,
        disputed: prepared.disputed,
        lessons: prepared.lessons,
        maxFindings: config.maxFindingsPerHunter,
        minutes: config.hunterTimeoutMinutes,
      };

      // 1. Hunters search in parallel, each in its own checkout of `base`.
      const reports: AgentTry<HuntReportValue>[] = yield* all(
        hunters.map((hunter) =>
          T3.agent.try(`hunt-${hunter.name}`, {
            project: repo.project,
            model: modelSelection(config.models[hunter.model]),
            title: `maintainerd: ${hunter.name} hunts ${repo.name} (round ${round})`,
            workspace: { type: "worktree", baseRef: base, startFromOrigin: false },
            runtimeMode: config.runtimeMode,
            brief: hunterBrief(hunter.name, lenses[hunter.name], ctx),
            returns: HuntReport,
            timeout: `${config.hunterTimeoutMinutes} minutes`,
          }),
        ),
        "unbounded",
      );

      const candidates: Candidate[] = [];
      hunters.forEach((hunter, index) => {
        const report = reports[index];
        if (report.outcome !== "done") return;
        report.value.findings.slice(0, config.maxFindingsPerHunter).forEach((found, k) =>
          candidates.push({ ...found, id: `r${round}-${hunter.name}-${k + 1}`, hunter: hunter.name, model: hunter.model, lens: lenses[hunter.name] }),
        );
      });

      // 2. The referee runs every test in a clean checkout. Only a cleanly failing test is proof.
      const verdicts: { outcome: string; value?: RefereeResult; reason?: string }[] = yield* all(
        candidates.map((candidate) =>
          T3.step.try(`referee-${candidate.id}`, { returns: Schema.Json }, promise(() => referee(repo, base, candidate.files)).pipe(Effect.map(plain))),
        ),
        2,
      );
      const proven = candidates.filter((_, index) => verdicts[index].outcome === "done" && verdicts[index].value?.verdict === "reproduced");

      // Two findings are "the same place" only when different hunters name the same file and the
      // same (known) symbol. One hunter's two findings in one function stay separate.
      const placeOf = (candidate: Candidate) => `${path.posix.normalize(candidate.path.replace(/^\.\//, "")).toLowerCase()}#${candidate.symbol.trim().toLowerCase()}`;
      const samePlace = (a: Candidate, b: Candidate) => a.hunter !== b.hunter && a.symbol.trim() !== "" && placeOf(a) === placeOf(b);
      const peersOf = (candidate: Candidate) => proven.filter((other) => samePlace(other, candidate)).map((other) => other.hunter);

      // 3. A skeptic from another model family tries to refute each proven bug (four at a time).
      const skeptics: { name: string; result: AgentTry<VerdictValue> }[] = yield* all(
        proven.map((candidate) => {
          const skeptic = pickSkeptic(config, candidate.model, candidate.id);
          const proof = verdicts[candidates.findIndex((other) => other.id === candidate.id)].value?.tail ?? "";
          return T3.agent
            .try(`skeptic-${candidate.id}`, {
              project: repo.project,
              model: modelSelection(config.models[skeptic]),
              title: `maintainerd: ${skeptic} checks ${candidate.id}`,
              workspace: { type: "worktree", baseRef: base, startFromOrigin: false },
              runtimeMode: config.runtimeMode,
              brief: skepticBrief(candidate, proof, ctx, label(candidate.model), peersOf(candidate)),
              returns: Verdict,
              timeout: `${config.skepticTimeoutMinutes} minutes`,
            })
            .pipe(Effect.map((result: AgentTry<VerdictValue>) => ({ name: skeptic, result })));
        }),
        4,
      );

      // 4. Confirmed bugs become issues, each with its own fix run.
      const outcomes: Record<string, { status: string; issue: string | null; reason: string }> = {};
      for (const [index, candidate] of candidates.entries()) {
        const verdict = verdicts[index];
        if (verdict.outcome !== "done") outcomes[candidate.id] = { status: "referee-failed", issue: null, reason: verdict.reason ?? "" };
        else if (verdict.value?.verdict !== "reproduced")
          outcomes[candidate.id] = { status: verdict.value?.verdict ?? "invalid", issue: null, reason: (verdict.value?.problems ?? []).join(" ") || tail(verdict.value?.tail ?? "", 5, 400) };
      }
      // Confirmed bugs in the same place become one issue that names every finder and carries
      // every finder's test: one fix passes them all if it is one bug, and must fix both if not.
      const confirmed: { candidate: Candidate; skeptic: string; judged: VerdictValue }[] = [];
      for (const [index, candidate] of proven.entries()) {
        const { name: skeptic, result } = skeptics[index];
        if (result.outcome !== "done") outcomes[candidate.id] = { status: "skeptic-failed", issue: null, reason: result.reason };
        else if (result.value.verdict !== "confirmed")
          outcomes[candidate.id] = { status: result.value.verdict, issue: result.value.duplicateOf || null, reason: result.value.reason };
        else confirmed.push({ candidate, skeptic, judged: result.value });
      }
      const groups: typeof confirmed = [];
      const twins: Record<string, Candidate> = {};
      for (const entry of confirmed) {
        const first = groups.find(
          (group) => samePlace(group.candidate, entry.candidate) && !(group.candidate.also ?? []).some((other) => other.hunter === entry.candidate.hunter),
        );
        if (first === undefined) {
          groups.push({ ...entry, candidate: { ...entry.candidate, files: [...entry.candidate.files] } });
          continue;
        }
        const primary = first.candidate;
        primary.also = [...(primary.also ?? []), { hunter: entry.candidate.hunter, model: entry.candidate.model }];
        const taken = new Set(primary.files.map((file) => file.path));
        for (const file of entry.candidate.files) if (!taken.has(file.path) && primary.files.length < 9) primary.files.push(file);
        twins[entry.candidate.id] = primary;
      }

      for (const { candidate, skeptic, judged } of groups) {
        if (dryRun) {
          outcomes[candidate.id] = { status: "would-file", issue: null, reason: judged.reason };
          continue;
        }
        const title = noMentions(judged.title.trim() || candidate.title);
        const proof = verdicts[candidates.findIndex((other) => other.id === candidate.id)].value?.tail ?? "";
        // Two steps, so a crash between them repeats neither. The issue step first looks for an
        // open issue with this title that carries this finding's marker: that covers a crash right
        // after GitHub created the issue but before T3 saved the step. A failed lookup fails the
        // step (better no issue this round than a duplicate).
        const filed: { outcome: string; value?: { number: number; url: string }; reason?: string } = yield* T3.step.try(
          `issue-${candidate.id}`,
          { returns: Schema.Json },
          Effect.gen(function* () {
            const open: { key: string; title: string; url: string }[] = yield* T3.issues.list({ project: repo.project, state: "open", query: title, limit: 50 });
            for (const same of open.filter((issue) => issue.title.trim() === title)) {
              const detail: { body?: string } = yield* T3.issues.read({ project: repo.project, url: same.url });
              if ((detail.body ?? "").includes(findingMarker(candidate.id))) return { number: issueNumber(same.url, same.key), url: same.url };
            }
            const created: { key: string; url: string } = yield* T3.issues.create({
              project: repo.project,
              title,
              body: issueBody(candidate, { base }, proof, { name: skeptic, label: label(skeptic), reason: judged.reason }, label(candidate.model)),
              labels: repo.labels,
            });
            return { number: issueNumber(created.url, created.key), url: created.url };
          }),
        );
        if (filed.outcome !== "done" || filed.value === undefined) {
          outcomes[candidate.id] = { status: "publish-failed", issue: null, reason: filed.reason ?? "" };
          continue;
        }
        const { number, url } = filed.value;
        const started: { outcome: string; reason?: string } = yield* T3.step.try(
          `fix-run-${candidate.id}`,
          { returns: Schema.Json },
          Effect.gen(function* () {
            yield* recordFinding(repo.name, {
              id: candidate.id,
              title,
              path: candidate.path,
              symbol: candidate.symbol,
              finder: candidate.hunter,
              status: "filed",
              issue: `#${number}`,
              at: Date.now(),
              reason: judged.reason,
            });
            yield* T3.start(
              bugWorkflow,
              plain({ repo: repo.name, issue: { number, url, title }, finding: { ...candidate, title, severity: judged.severity, skeptic, skepticReason: judged.reason }, base }),
              { key: url },
            );
            return null;
          }),
        );
        outcomes[candidate.id] = started.outcome === "done"
          ? { status: "filed", issue: url, reason: judged.reason }
          : { status: "filed-without-fix-run", issue: url, reason: started.reason ?? "" };
      }
      const CONFIRMED = ["filed", "filed-without-fix-run", "would-file", "publish-failed"];
      // A twin shares its primary's fate. Only a twin of a filed (or would-be-filed) bug counts as
      // settled; a twin of a failed publish stays transient, so the bug is not forgotten.
      for (const [id, first] of Object.entries(twins)) {
        const theirs = outcomes[first.id];
        outcomes[id] = ["filed", "filed-without-fix-run", "would-file"].includes(theirs.status)
          ? { status: "corroborated", issue: theirs.issue, reason: `Same place as ${first.id}, found independently.` }
          : { ...theirs, reason: `Same place as ${first.id}: ${theirs.reason}` };
      }

      // 5. Remember what was looked at and how each hunter did.
      yield* T3.step(
        "remember",
        { returns: Schema.Json },
        Effect.gen(function* () {
          const now = Date.now();
          if (!dryRun) yield* change<Coverage>(key(repo.name, "coverage"), {}, (coverage) => {
            const next = { ...coverage };
            hunters.forEach((hunter, index) => {
              const report = reports[index];
              if (report.outcome !== "done") return;
              for (const file of report.value.inspected) {
                const clean = path.posix.normalize(file.replace(/^\.\//, ""));
                if (clean !== "." && !path.posix.isAbsolute(clean) && !clean.startsWith("../")) next[clean] = { at: now, by: hunter.name, base };
              }
            });
            return next;
          });
          if (!dryRun) yield* entry(key(repo.name, "lastBase")).set(base);
          for (const candidate of candidates) {
            const outcome = outcomes[candidate.id];
            if (dryRun || outcome.status === "filed" || outcome.status === "filed-without-fix-run" || TRANSIENT.includes(outcome.status)) continue;
            yield* recordFinding(repo.name, {
              id: candidate.id,
              title: candidate.title,
              path: candidate.path,
              symbol: candidate.symbol,
              finder: candidate.hunter,
              status: outcome.status,
              issue: outcome.issue,
              at: now,
              reason: outcome.reason.slice(0, 500),
            });
          }
          const updates: Record<string, Partial<Score>> = {};
          hunters.forEach((hunter, index) => {
            const mine = candidates.filter((candidate) => candidate.hunter === hunter.name);
            const status = (wanted: string[]) => mine.filter((candidate) => wanted.includes(outcomes[candidate.id].status)).length;
            updates[hunter.name] = {
              rounds: reports[index].outcome === "done" ? 1 : 0,
              proposed: mine.length,
              reproduced: mine.filter((candidate) => proven.includes(candidate)).length,
              confirmed: status([...CONFIRMED, "corroborated"]),
              filed: status(["filed", "filed-without-fix-run"]),
            };
          });
          if (!dryRun) yield* bumpScores(repo.name, updates);
          return null;
        }),
      );

      return {
        repo: repo.name,
        round,
        base,
        dryRun,
        hunters: hunters.map((hunter, index) => {
          const report = reports[index];
          return {
            name: hunter.name,
            model: label(hunter.model),
            lens: lenses[hunter.name],
            ok: report.outcome === "done",
            note: report.outcome === "done" ? report.value.summary : report.reason,
            findings: report.outcome === "done" ? report.value.findings.length : 0,
          };
        }),
        findings: candidates.map((candidate) => ({ id: candidate.id, title: candidate.title, finder: candidate.hunter, ...outcomes[candidate.id] })),
      };
    }),
);

// ---------------------------------------------------------------------------------------------
// maintainerd: the clock
// ---------------------------------------------------------------------------------------------

/** The enabled repositories whose last hunt is at least `huntEveryHours` old, claimed for `now`. */
export const claimDueRepos = (config: FleetConfig, now: number) =>
  Effect.gen(function* () {
    if (!config.enabled) return [] as string[];
    const due: string[] = [];
    for (const repo of config.repos.filter((candidate) => candidate.enabled)) {
      let claimed = false;
      yield* change<number>(key(repo.name, "lastHunt"), 0, (last) => {
        claimed = now - last >= config.huntEveryHours * 3_600_000;
        return claimed ? now : last;
      });
      if (claimed) due.push(repo.name);
    }
    return due;
  });

export const schedulerWorkflow = T3.workflow(
  "maintainerd",
  { version: 1, payload: T3.Tick, triggers: [T3.every("30 minutes")] },
  (tick: { scheduledAt: string }) =>
    Effect.gen(function* () {
      const due: string[] = yield* T3.step(
        "due",
        { returns: Schema.Json },
        Effect.flatMap(sync(() => loadConfig()), (config: FleetConfig) => claimDueRepos(config, Date.now())),
      );
      if (due.length === 0) return yield* T3.skip("No hunt is due.");
      yield* T3.step(
        "start",
        { returns: Schema.Json },
        Effect.forEach(due, (repo: string) => T3.start(huntWorkflow, { repo }, { key: `${repo}@${tick.scheduledAt}` })),
      );
      return { started: due };
    }),
);

export default [schedulerWorkflow, huntWorkflow, bugWorkflow];
