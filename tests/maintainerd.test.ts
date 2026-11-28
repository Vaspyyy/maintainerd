import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { fakeT3, install, runBody } from "./fake-t3.ts";
import {
  BROKEN_TEST,
  FIXED_LIB,
  PASSING_TEST,
  REPRODUCER,
  commitInWorktree,
  commitMore,
  git,
  makeFixture,
  type Fixture,
} from "./fixture.ts";

install(fakeT3().T3);
const wf = await import("../workflows/maintainerd.ts");

// gh is the one outside program the tests stand in for.
const realExec = wf.io.exec;
const gh: { args: string[]; input?: string }[] = [];
wf.io.exec = async (command, args, options = {}) => {
  if (command !== "gh") return realExec(command, args, options);
  gh.push({ args, input: options.input });
  if (args[1] === "list") return { code: 0, stdout: "\n", stderr: "", timedOut: false };
  if (args[1] === "create") return { code: 0, stdout: "https://github.com/o/r/pull/7\n", stderr: "", timedOut: false };
  return { code: 1, stdout: "", stderr: `unexpected gh ${args.join(" ")}`, timedOut: false };
};

const fixture = (t: { after: (fn: () => void) => void }, overrides: Record<string, unknown> = {}) => {
  const fx = makeFixture(overrides);
  const dirs: string[] = [];
  t.after(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    fx.cleanup();
  });
  const repo = () => wf.repoNamed(wf.loadConfig(), "fixture");
  const worktree = (base: string, files: Record<string, string>, message: string) => {
    const made = commitInWorktree(fx.project, base, files, message);
    dirs.push(made.dir);
    return made;
  };
  return { ...fx, repo, worktree };
};

const finding = (file: { path: string; content: string }, title = "clamp ignores its lower bound") => ({
  title,
  problem: "clamp(-5, 0, 10) returns -5.",
  expected: "A value between lo and hi, as the name says.",
  evidence: "lib.mjs:1 only applies Math.min.",
  path: "lib.mjs",
  symbol: "clamp",
  severity: "medium",
  files: [file],
  fixIdea: "Apply Math.max(lo, …) as well.",
});

const bugPayload = (base: string) => ({
  repo: "fixture",
  issue: { number: 101, url: "https://github.com/o/r/issues/101", title: "clamp ignores its lower bound" },
  finding: { ...finding(REPRODUCER), id: "r1-flash-1-1", hunter: "flash-1", model: "flash", lens: "Edge-case input", skeptic: "terra", skepticReason: "Real." },
  base,
});

const stored = (kv: Map<string, string>, key: string) => (kv.has(key) ? JSON.parse(kv.get(key) as string) : undefined);

// ---------------------------------------------------------------------------------------------

test("config: defaults, model families and option lists", (t) => {
  const fx = fixture(t);
  const config = wf.loadConfig(fx.configPath);
  assert.equal(config.runtimeMode, "full-access");
  assert.equal(config.maxFindingsPerHunter, 3);
  assert.deepEqual(config.lenses, wf.DEFAULT_LENSES);
  assert.equal(config.models.flash.family, "deepseek");
  assert.equal(config.models.terra.family, "codex");
  assert.deepEqual(config.models.flash.options, [{ id: "variant", value: "high" }]);
  const repo = config.repos[0];
  assert.equal(repo.remote, "origin");
  assert.equal(repo.branch, "main");
  assert.equal(repo.autoFix, false);
  assert.match(repo.reproducerExample, /^tests\/maintainerd_<name>/);
});

test("config: every problem is reported at once", () => {
  assert.throws(
    () =>
      wf.parseConfig({
        runtimeMode: "yolo",
        models: { terra: { instanceId: "codex", model: "gpt-6.1-terra" } },
        hunters: [{ name: "Bad Name", model: "missing" }],
        repos: [],
      }),
    (error: Error) =>
      /runtimeMode/.test(error.message) &&
      /hunters\[0\]\.name/.test(error.message) &&
      /names the model "missing"/.test(error.message) &&
      /repos must list/.test(error.message),
  );
});

test("lenses rotate each round and skeptics come from another model family", (t) => {
  const fx = fixture(t);
  const config = wf.loadConfig(fx.configPath);
  const names = config.hunters.map((hunter) => hunter.name);
  const round1 = wf.assignLenses(names, 1, config.lenses);
  const round2 = wf.assignLenses(names, 2, config.lenses);
  assert.equal(new Set(Object.values(round1)).size, names.length);
  for (const name of names) assert.notEqual(round1[name], round2[name]);
  for (const salt of ["a", "b", "c", "d"]) {
    assert.notEqual(config.models[wf.pickSkeptic(config, "flash", salt)].family, "deepseek");
    assert.equal(wf.pickSkeptic(config, "terra", salt), "hydrogen");
    assert.equal(wf.pickSkeptic(config, "flash", salt), wf.pickSkeptic(config, "flash", salt));
  }
});

test("stale files put changed code first, then code never looked at", () => {
  const now = Date.now();
  const list = wf.staleFiles(
    ["src/a.py", "src/b.py", "src/c.py", "tests/test_a.py", "README.md"],
    ["src/c.py"],
    { "src/a.py": { at: now - 3_600_000 * 5, by: "terra", base: "x" } },
    ["tests"],
    now,
  );
  assert.deepEqual(list, ["src/c.py (never inspected)", "src/b.py (never inspected)", "src/a.py (inspected 5 hours ago by terra)"]);
});

test("the referee counts only a test that fails cleanly as proof", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const base = git(fx.project, "rev-parse", "HEAD");
  const proven = await wf.referee(repo, base, [REPRODUCER]);
  assert.equal(proven.verdict, "reproduced");
  assert.deepEqual(proven.failed, ["tests/maintainerd_clamp_lower.test.mjs::testLowerBound"]);
  assert.equal((await wf.referee(repo, base, [PASSING_TEST])).verdict, "passes");
  assert.equal((await wf.referee(repo, base, [BROKEN_TEST])).verdict, "broken");
  for (const bad of ["lib2.mjs", "tests/basic.test.mjs", "tests/../lib.mjs", "/etc/passwd"]) {
    const result = await wf.referee(repo, base, [{ path: bad, content: "x" }]);
    assert.equal(result.verdict, "invalid", bad);
  }
  assert.equal(git(fx.project, "worktree", "list").split("\n").length, 1, "no checkout is left behind");
});

test("a fix passes only if it builds on the reproducer, leaves it alone and breaks nothing", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const repro = await wf.commitReproducer(repo, [REPRODUCER], "test: reproduce #1", "refs/maintainerd/issue-1");
  assert.equal(repro.verdict, "reproduced");
  if (repro.verdict !== "reproduced") return;
  assert.equal(git(fx.project, "rev-parse", "refs/maintainerd/issue-1"), repro.commit);
  const baseline = await wf.suiteBaseline(repo, repro.base);
  assert.deepEqual(baseline.failed, []);
  const check = (commit: string) => wf.verifyFix(repo, { reproCommit: repro.commit, commit, files: [REPRODUCER.path], baseline: baseline.failed });

  const good = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  assert.deepEqual((await check(good.commit)).problems, []);

  const cheat = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, [REPRODUCER.path]: "export function testLowerBound() {}\n" }, "cheat");
  assert.match((await check(cheat.commit)).problems.join(" "), /changes the reproducer/);

  const workflowEdit = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, ".github/workflows/ci.yml": "on: push\n" }, "ci");
  assert.match((await check(workflowEdit.commit)).problems.join(" "), /\.github/);

  const unrelated = fx.worktree(repro.base, { "lib.mjs": FIXED_LIB }, "unrelated");
  assert.match((await check(unrelated.commit)).problems.join(" "), /does not build on the reproducer/);

  const breaks = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB.replace("x * 2", "x * 3") }, "breaks");
  const broken = await check(breaks.commit);
  assert.deepEqual(broken.newFailures, ["tests/basic.test.mjs::testDouble"]);
  assert.equal(broken.ok, false);

  assert.match((await check("HEAD please")).problems.join(" "), /not a commit id/);
  assert.match((await check("0123456789abcdef0123456789abcdef01234567")).problems.join(" "), /does not exist/);
});

test("a hunt round: hunters, referee, skeptic, one issue and one fix run", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  const { T3, log, kv } = fakeT3({
    openIssues: [{ displayKey: "#3", title: "Old problem" }],
    agent: (name) => {
      if (name === "hunt-flash-1")
        return { summary: "Looked at clamp.", inspected: ["lib.mjs", "./tests/basic.test.mjs", "/abs/elsewhere.py"], findings: [finding(REPRODUCER), finding(PASSING_TEST, "clamp is wrong inside")] };
      if (name === "hunt-terra") return { summary: "One idea.", inspected: ["lib.mjs"], findings: [finding(BROKEN_TEST, "broken test")] };
      if (name === "hunt-hydrogen") throw new Error("model unavailable");
      if (name.startsWith("hunt-")) return { summary: "Nothing found.", inspected: [], findings: [] };
      if (name.startsWith("skeptic-"))
        return { verdict: "confirmed", reason: "The name and docs promise a value within [lo, hi].", duplicateOf: "", severity: "medium", title: "clamp ignores its lower bound" };
      throw new Error(`unexpected agent ${name}`);
    },
  });
  install(T3);
  const { value, stop } = await runBody(wf.huntWorkflow, { repo: "fixture" });
  assert.equal(stop, undefined);
  assert.equal(value.round, 1);
  assert.equal(value.base, base);
  const status = Object.fromEntries(value.findings.map((found: any) => [found.id, found.status]));
  assert.deepEqual(status, { "r1-terra-1": "broken", "r1-flash-1-1": "filed", "r1-flash-1-2": "passes" });
  assert.equal(value.hunters.find((hunter: any) => hunter.name === "hydrogen").ok, false);

  // Every hunter got its own lens and checkout, and the known issues.
  const hunts = log.agents.filter((call) => call.name.startsWith("hunt-"));
  assert.equal(hunts.length, 5);
  assert.equal(new Set(hunts.map((call) => call.options.brief.split("## Your lens this round\n")[1].split("\n")[0])).size, 5);
  for (const call of hunts) {
    assert.deepEqual(call.options.workspace, { type: "worktree", baseRef: base, startFromOrigin: false });
    assert.match(call.options.brief, /#3 Old problem/);
  }
  assert.deepEqual(hunts.find((call) => call.name === "hunt-flash-1")?.options.model, {
    instanceId: "opencode",
    model: "deepseek/deepseek-flash",
    options: [{ id: "variant", value: "high" }],
  });

  // The skeptic came from another family and saw the referee's output.
  const skeptic = log.agents.find((call) => call.name === "skeptic-r1-flash-1-1");
  assert.notEqual(skeptic?.options.model.instanceId, "opencode");
  assert.match(skeptic?.options.brief, /testLowerBound/);

  // One issue with the proof, and its fix run.
  assert.equal(log.issues.length, 1);
  assert.equal(log.issues[0].title, "clamp ignores its lower bound");
  assert.match(log.issues[0].body, /maintainerd finding=r1-flash-1-1/);
  assert.ok(log.issues[0].body.includes(REPRODUCER.content.trim()));
  assert.match(log.issues[0].body, /DeepSeek V4\.1 Flash 1017 reported it/);
  assert.equal(log.starts.length, 1);
  assert.equal(log.starts[0].workflow, "maintainerd-bug");
  assert.equal(log.starts[0].payload.issue.number, 101);
  assert.equal(log.starts[0].options.key, "https://github.com/o/r/issues/101");

  // Memory: coverage, scores, registry, last base.
  const coverage = stored(kv, "maintainerd/fixture/coverage");
  assert.deepEqual(Object.keys(coverage).sort(), ["lib.mjs", "tests/basic.test.mjs"]);
  const scores = stored(kv, "maintainerd/fixture/scores");
  assert.deepEqual(scores["flash-1"], { rounds: 1, proposed: 2, reproduced: 1, confirmed: 1, filed: 1, fixed: 0, merged: 0, rejected: 0 });
  assert.equal(scores.hydrogen.rounds, 0);
  assert.equal(stored(kv, "maintainerd/fixture/finding/r1-flash-1-2").status, "passes");
  assert.equal(stored(kv, "maintainerd/fixture/lastBase"), base);

  // The next round rotates the lenses and knows about the filed bug.
  const before = hunts.find((call) => call.name === "hunt-flash-1")?.options.brief;
  log.agents.length = 0;
  const second = await runBody(wf.huntWorkflow, { repo: "fixture" });
  assert.equal(second.value.round, 2);
  const after = log.agents.find((call) => call.name === "hunt-flash-1")?.options.brief;
  assert.notEqual(before.split("## Your lens")[1].split("\n")[1], after.split("## Your lens")[1].split("\n")[1]);
  assert.match(after, /clamp ignores its lower bound \(filed, #101; lib\.mjs\)/);
});

test("a dry run files nothing and leaves the scores alone", async (t) => {
  fixture(t);
  const { T3, log, kv } = fakeT3({
    agent: (name) => {
      if (name === "hunt-flash-2") return { summary: "Found one.", inspected: ["lib.mjs"], findings: [finding(REPRODUCER)] };
      if (name.startsWith("hunt-")) return { summary: "Nothing.", inspected: [], findings: [] };
      return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "low", title: "" };
    },
  });
  install(T3);
  const { value } = await runBody(wf.huntWorkflow, { repo: "fixture", dryRun: true, hunters: ["flash-2", "terra"] });
  assert.equal(value.hunters.length, 2);
  assert.deepEqual(value.findings.map((found: any) => found.status), ["would-file"]);
  assert.equal(log.issues.length, 0);
  assert.equal(log.starts.length, 0);
  assert.equal(value.round, 1);
  for (const name of ["scores", "lastBase", "coverage", "round"]) assert.equal(stored(kv, `maintainerd/fixture/${name}`), undefined, name);
});

test("a bug run: approval, fix, verify, push, pull request, merge", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  gh.length = 0;
  const prStates = [
    { state: "open", checks: "passing", mergeability: "mergeable" },
    { state: "merged", checks: "passing", mergeability: "mergeable" },
  ];
  let fixCommit = "";
  const { T3, log, kv } = fakeT3({
    ask: () => ({ choice: "Fix it" }),
    agent: (name, options) => {
      assert.equal(name, "fix");
      const made = fx.worktree(options.workspace.baseRef, { "lib.mjs": FIXED_LIB }, "fix: clamp applies its lower bound (#101)");
      fixCommit = made.commit;
      return { status: "fixed", commit: made.commit, summary: "clamp now applies lo as well.", blockedReason: "" };
    },
    prWait: (name) => (name.startsWith("checks-") ? prStates.shift() : undefined),
  });
  install(T3);
  const { value, stop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.equal(stop, undefined);
  assert.deepEqual(value, { pr: "https://github.com/o/r/pull/7", state: "merged", revisions: 0 });
  assert.equal(log.asks.length, 1);
  assert.deepEqual(log.asks[0].options.choices.map((choice: any) => choice.value), ["Fix it", "Not a bug", "Leave it open"]);

  // The verified commit is on the remote branch; the reproducer commit sits right below it.
  assert.equal(git(fx.origin, "rev-parse", "refs/heads/maintainerd/issue-101"), fixCommit);
  assert.equal(git(fx.project, "rev-parse", "refs/maintainerd/issue-101"), git(fx.project, "rev-parse", `${fixCommit}^`));
  assert.match(git(fx.project, "log", "-1", "--format=%B", "refs/maintainerd/issue-101"), /Found-by: flash-1 \(DeepSeek V4\.1 Flash 1017\)/);

  const create = gh.find((call) => call.args[1] === "create");
  assert.ok(create);
  assert.deepEqual(create.args.slice(create.args.indexOf("--head"), create.args.indexOf("--head") + 2), ["--head", "maintainerd/issue-101"]);
  assert.match(create.input ?? "", /^> \[!NOTE\]\n> 🤖 The account owner approved this fix after their maintainerd fleet found the bug\. GPT-6\.1 Terra fixed it and wrote this up\./);
  assert.match(create.input ?? "", /Fixes #101/);
  assert.match(create.input ?? "", /clamp now applies lo as well\./);

  const scores = stored(kv, "maintainerd/fixture/scores");
  assert.equal(scores["flash-1"].fixed, 1);
  assert.equal(scores["flash-1"].merged, 1);
});

test("a blocked pull request goes back to the same fixer thread, and the revision is pushed", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  let fixerDir = "";
  let revised = "";
  const prStates = [
    { state: "open", checks: "failing", mergeability: "mergeable" },
    { state: "merged", checks: "passing", mergeability: "mergeable" },
  ];
  const { T3, log } = fakeT3({
    ask: () => ({ choice: "Fix it" }),
    agent: (name, options) => {
      if (name === "fix") {
        const made = fx.worktree(options.workspace.baseRef, { "lib.mjs": FIXED_LIB }, "fix");
        fixerDir = made.dir;
        return { status: "fixed", commit: made.commit, summary: "Fixed.", blockedReason: "" };
      }
      if (name === "revise-1") {
        assert.deepEqual(options.thread, { threadId: "thread-fix" });
        assert.match(options.brief, /checks are failing/);
        revised = commitMore(fixerDir, { "lib.mjs": `${FIXED_LIB}// reviewed\n` }, "fix: address review");
        return { status: "fixed", commit: revised, summary: "Addressed the review.", blockedReason: "" };
      }
      throw new Error(`unexpected agent ${name}`);
    },
    prWait: (name) => (name.startsWith("checks-") ? prStates.shift() : undefined),
  });
  install(T3);
  const { value, stop: debugStop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.equal(debugStop, undefined);
  assert.equal(value.state, "merged");
  assert.equal(value.revisions, 1);
  assert.deepEqual(log.agents.map((call) => call.name), ["fix", "revise-1"]);
  assert.equal(git(fx.origin, "rev-parse", "refs/heads/maintainerd/issue-101"), revised);
});

test("a rejected commit goes back to the fixer with the referee's reasons", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  let fixerDir = "";
  const { T3, log } = fakeT3({
    ask: () => ({ choice: "Fix it" }),
    agent: (name, options) => {
      if (name === "fix") {
        const made = fx.worktree(options.workspace.baseRef, { [REPRODUCER.path]: "export function testLowerBound() {}\n" }, "cheat");
        fixerDir = made.dir;
        return { status: "fixed", commit: made.commit, summary: "Fixed.", blockedReason: "" };
      }
      if (name === "retry-initial-0") {
        assert.match(options.brief, /changes the reproducer test/);
        assert.match(options.brief, /git reset --soft/);
        // Undoing it in a new commit is not enough: the bad commit would still be pushed.
        const undo = commitMore(fixerDir, { [REPRODUCER.path]: REPRODUCER.content, "lib.mjs": FIXED_LIB }, "undo and fix");
        return { status: "fixed", commit: undo, summary: "Fixed.", blockedReason: "" };
      }
      if (name === "retry-initial-1") {
        assert.match(options.brief, /changes the reproducer test/);
        // Rewriting the unpushed commits is allowed and makes a clean history.
        git(fixerDir, "reset", "--quiet", "--soft", options.brief.match(/git reset --soft ([0-9a-f]{40})/)[1]);
        git(fixerDir, "commit", "--quiet", "-m", "fix: clamp applies its lower bound");
        return { status: "fixed", commit: git(fixerDir, "rev-parse", "HEAD"), summary: "Fixed cleanly.", blockedReason: "" };
      }
      throw new Error(`unexpected agent ${name}`);
    },
    prWait: () => ({ state: "merged", checks: "passing", mergeability: "mergeable" }),
  });
  install(T3);
  const { value, stop: debugStop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.equal(debugStop, undefined);
  assert.equal(value.state, "merged");
  assert.deepEqual(log.agents.map((call) => call.name), ["fix", "retry-initial-0", "retry-initial-1"]);
});

test("not a bug: the issue closes as not planned and the hunters learn the reason", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  const { T3, log, kv } = fakeT3({ ask: () => ({ choice: "Not a bug", reason: "clamp only caps the top on purpose." }) });
  install(T3);
  kv.set("maintainerd/fixture/finding/r1-flash-1-1", JSON.stringify({ id: "r1-flash-1-1", title: "t", path: "lib.mjs", symbol: "clamp", finder: "flash-1", status: "filed", issue: "#101", at: 1, reason: "" }));
  const { stop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.match(stop?.reason ?? "", /Not a bug/);
  assert.equal(log.agents.length, 0);
  assert.deepEqual(log.states, [{ url: "https://github.com/o/r/issues/101", state: "Closed as not planned" }]);
  assert.match(log.comments[0].body, /clamp only caps the top on purpose\./);
  assert.equal(stored(kv, "maintainerd/fixture/lessons")[0].reason, "clamp only caps the top on purpose.");
  assert.equal(stored(kv, "maintainerd/fixture/finding/r1-flash-1-1").status, "not-a-bug");
  assert.equal(stored(kv, "maintainerd/fixture/scores")["flash-1"].rejected, 1);
});

test("a bug fixed meanwhile on the branch closes its issue without a fixer", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  const upstream = fx.worktree(base, { "lib.mjs": FIXED_LIB }, "someone fixed it");
  git(fx.project, "push", "--quiet", "origin", `${upstream.commit}:refs/heads/main`);
  const { T3, log } = fakeT3({ ask: () => ({ choice: "Fix it" }) });
  install(T3);
  const { stop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.match(stop?.reason ?? "", /Already fixed/);
  assert.equal(log.agents.length, 0);
  assert.deepEqual(log.states.map((state) => state.state), ["Closed"]);
});

test("silence is not approval, and auto-fix skips the question", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  const quiet = fakeT3({ ask: () => undefined });
  install(quiet.T3);
  const { stop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.match(stop?.reason ?? "", /No answer/);
  assert.equal(quiet.log.agents.length, 0);

  const config = JSON.parse(await import("node:fs").then((fs) => fs.readFileSync(fx.configPath, "utf8")));
  config.repos[0].autoFix = true;
  await import("node:fs").then((fs) => fs.writeFileSync(fx.configPath, JSON.stringify(config)));
  gh.length = 0;
  const auto = fakeT3({
    agent: (_name, options) => {
      const made = fx.worktree(options.workspace.baseRef, { "lib.mjs": FIXED_LIB }, "fix");
      return { status: "fixed", commit: made.commit, summary: "Fixed.", blockedReason: "" };
    },
    prWait: () => ({ state: "merged", checks: "passing", mergeability: "mergeable" }),
  });
  install(auto.T3);
  const { value, stop: debugStop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.equal(debugStop, undefined);
  assert.equal(value.state, "merged");
  assert.equal(auto.log.asks.length, 0);
  assert.match(gh.find((call) => call.args[1] === "create")?.input ?? "", /auto-fix is on for this repository/);
});

test("a fixer that needs a decision stops the run and says why on the issue", async (t) => {
  const fx = fixture(t);
  const base = git(fx.project, "rev-parse", "HEAD");
  const { T3, log } = fakeT3({
    ask: () => ({ choice: "Fix it" }),
    agent: () => ({ status: "blocked", commit: "", summary: "", blockedReason: "Should clamp throw when lo > hi?" }),
  });
  install(T3);
  const { stop } = await runBody(wf.bugWorkflow, bugPayload(base));
  assert.match(stop?.reason ?? "", /needs a decision/);
  assert.match(log.comments[0].body, /Should clamp throw when lo > hi\?/);
  assert.equal(git(fx.origin, "branch", "--list", "maintainerd/*"), "");
});

test("the clock starts a hunt only when one is due", async (t) => {
  const fx = fixture(t);
  const { T3, log, kv } = fakeT3();
  install(T3);
  const config = wf.loadConfig(fx.configPath);
  const now = Date.parse("2026-11-28T10:00:00Z");
  const claim = (at: number, from = config) => runBody({ body: () => wf.claimDueRepos(from, at) }, null).then((result) => result.value);
  assert.deepEqual(await claim(now), ["fixture"]);
  assert.deepEqual(await claim(now + 3_600_000), []);
  assert.deepEqual(await claim(now + 7 * 3_600_000), ["fixture"]);
  assert.deepEqual(await claim(now + 99 * 3_600_000, { ...config, enabled: false }), []);

  kv.clear();
  const first = await runBody(wf.schedulerWorkflow, { scheduledAt: "2026-11-28T10:00:00Z" });
  assert.deepEqual(first.value, { started: ["fixture"] });
  assert.deepEqual(log.starts, [{ workflow: "maintainerd-hunt", payload: { repo: "fixture" }, options: { key: "fixture@2026-11-28T10:00:00Z" } }]);
  const second = await runBody(wf.schedulerWorkflow, { scheduledAt: "2026-11-28T10:30:00Z" });
  assert.equal(second.stop?.skipped, true);
});

test("the file defines the three workflows T3 should load", () => {
  assert.deepEqual(wf.default.map((definition: any) => definition.name), ["maintainerd", "maintainerd-hunt", "maintainerd-bug"]);
  assert.deepEqual(wf.schedulerWorkflow.triggers, [{ kind: "schedule", every: "30 minutes" }]);
});

export type { Fixture };

test("fleet.example.json is a valid configuration", async () => {
  const { readFileSync } = await import("node:fs");
  const config = wf.parseConfig(JSON.parse(readFileSync(new URL("../fleet.example.json", import.meta.url), "utf8")), "fleet.example.json");
  assert.equal(config.hunters.length, 5);
  assert.deepEqual(config.skeptics, ["terra", "hydrogen"]);
  assert.match(config.repos[0].test.command[0], /^\/.*\/\.local\/share\/maintainerd\/venvs\/my-library\/bin\/python$/);
});

// ---------------------------------------------------------------------------------------------
// Review fixes

test("proof needs a failing test name: a bare crash or exit code is broken", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const base = git(fx.project, "rev-parse", "HEAD");
  const crash = { path: "tests/maintainerd_crash.test.mjs", content: "process.exit(1);\n" };
  const result = await wf.referee(repo, base, [crash]);
  assert.equal(result.verdict, "broken");
  assert.match(result.tail, /without a failing test name/);
});

test("a reproducer may not reach through a symbolic link", async (t) => {
  const fx = fixture(t);
  const { symlinkSync, mkdirSync, existsSync } = await import("node:fs");
  const outside = `${fx.root}/outside`;
  mkdirSync(outside);
  const made = fx.worktree(git(fx.project, "rev-parse", "HEAD"), { "notes.txt": "x\n" }, "placeholder");
  symlinkSync(outside, `${made.dir}/tests/external`);
  git(made.dir, "add", "tests/external");
  git(made.dir, "commit", "--quiet", "-m", "add a symlink");
  const base = git(made.dir, "rev-parse", "HEAD");
  const result = await wf.referee(fx.repo(), base, [{ path: "tests/external/evil.test.mjs", content: "export function testX() {}\n" }]);
  assert.equal(result.verdict, "invalid");
  assert.match(result.problems.join(" "), /symbolic link tests\/external/);
  assert.equal(existsSync(`${outside}/evil.test.mjs`), false);
});

test("every pushed commit is checked, not just the end result", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const repro = await wf.commitReproducer(repo, [REPRODUCER], "test: reproduce #1", "refs/maintainerd/issue-1");
  if (repro.verdict !== "reproduced") throw new Error("no reproducer");
  const check = (commit: string, pushed?: string) =>
    wf.verifyFix(repo, { reproCommit: repro.commit, commit, files: [REPRODUCER.path], baseline: [], reproIds: repro.failed, pushed });

  // A workflow edit that a later commit reverts still gets pushed.
  const sneaky = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, ".github/workflows/x.yml": "on: push\n" }, "fix and ci");
  git(sneaky.dir, "rm", "--quiet", ".github/workflows/x.yml");
  git(sneaky.dir, "commit", "--quiet", "-m", "undo ci");
  assert.match((await check(git(sneaky.dir, "rev-parse", "HEAD"))).problems.join(" "), /touches \.github\/workflows\/x\.yml/);

  // Existing tests and protected files are off limits; new tests are fine.
  const editsTest = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, "tests/basic.test.mjs": "export function testUpper() {}\n" }, "weaken");
  assert.match((await check(editsTest.commit)).problems.join(" "), /existing test file tests\/basic\.test\.mjs/);
  const conftest = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, "tests/conftest.py": "" }, "conftest");
  assert.match((await check(conftest.commit)).problems.join(" "), /touches tests\/conftest\.py/);
  const newTest = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, "tests/clamp_more.test.mjs": `import { clamp } from "../lib.mjs";\nexport function testMore() { if (clamp(11, 0, 10) !== 10) throw new Error("x"); }\n` }, "more tests");
  assert.deepEqual((await check(newTest.commit)).problems, []);

  // A revision must build on what is already pushed.
  const good = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  const restart = fx.worktree(repro.commit, { "lib.mjs": `${FIXED_LIB}// again\n` }, "restart");
  assert.match((await check(restart.commit, good.commit)).problems.join(" "), /already pushed/);
  const onTop = commitMore(good.dir, { "lib.mjs": `${FIXED_LIB}// tidy\n` }, "tidy");
  assert.deepEqual((await check(onTop, good.commit)).problems, []);
});

test("a skipped reproducer is not a passing one", async (t) => {
  const fx = fixture(t);
  const repo = { ...fx.repo(), protectedPaths: [".github/"] };
  const repro = await wf.commitReproducer(repo, [REPRODUCER], "test: reproduce #1", "refs/maintainerd/issue-1");
  if (repro.verdict !== "reproduced") throw new Error("no reproducer");
  assert.deepEqual(repro.failed, ["tests/maintainerd_clamp_lower.test.mjs::testLowerBound"]);
  // The "fix" makes the runner skip files whose name mentions maintainerd, so it exits 0.
  const runner = git(fx.project, "show", `${repro.commit}:run-tests.mjs`).replace("let failed = 0;", "let failed = 0;\nfiles = files.filter((f) => !f.includes(\"maintainerd\"));");
  const cheat = fx.worktree(repro.commit, { "run-tests.mjs": runner }, "skip it");
  const result = await wf.verifyFix(repo, { reproCommit: repro.commit, commit: cheat.commit, files: [REPRODUCER.path], baseline: [], reproIds: repro.failed });
  assert.match(result.problems.join(" "), /did not pass by name/);
});

test("merging the upstream branch is allowed; merging anything else is not", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const repro = await wf.commitReproducer(repo, [REPRODUCER], "test: reproduce #1", "refs/maintainerd/issue-1");
  if (repro.verdict !== "reproduced") throw new Error("no reproducer");
  // Upstream moves on, including a workflow change by someone else.
  const upstream = fx.worktree(repro.base, { "README.md": "hello\n", ".github/workflows/ci.yml": "on: push\n" }, "upstream work");
  git(fx.project, "push", "--quiet", "origin", `${upstream.commit}:refs/heads/main`);
  git(fx.project, "fetch", "--quiet", "origin", "main");
  const fix = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  git(fix.dir, "merge", "--quiet", "--no-edit", "origin/main");
  const merged = git(fix.dir, "rev-parse", "HEAD");
  assert.deepEqual((await wf.verifyFix(repo, { reproCommit: repro.commit, commit: merged, files: [REPRODUCER.path], baseline: [] })).problems, []);

  const side = fx.worktree(repro.base, { "side.txt": "x\n" }, "side branch");
  const fix2 = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  git(fix2.dir, "merge", "--quiet", "--no-edit", side.commit);
  const bad = await wf.verifyFix(repo, { reproCommit: repro.commit, commit: git(fix2.dir, "rev-parse", "HEAD"), files: [REPRODUCER.path], baseline: [] });
  assert.match(bad.problems.join(" "), /not on origin\/main/);
});

test("issue numbers come from the address, mentions are defused, fences hold", () => {
  assert.equal(wf.issueNumber("https://github.com/o/r/issues/42", "whatever"), 42);
  assert.equal(wf.issueNumber("https://example.invalid/x", "o/r#7"), 7);
  assert.throws(() => wf.issueNumber("https://example.invalid/x", "abc"));
  assert.equal(wf.noMentions("ping @octocat and a@b, mail me"), "ping @​octocat and a@​b, mail me");
  const candidate = { ...finding({ path: "tests/x.test.mjs", content: "const s = `````;\n" }), id: "r1-a-1", hunter: "a", model: "terra", lens: "l" };
  const body = wf.issueBody(candidate, { base: "0".repeat(40) }, "out", { name: "hydrogen", label: "H", reason: "ok @someone" }, "T");
  assert.ok(body.includes("``````js\nconst s = `````;\n\n``````"));
  assert.ok(body.includes("ok @​someone"));
  assert.ok(body.startsWith(wf.findingMarker("r1-a-1")));
});

test("config: every hunter needs a skeptic from another model family", () => {
  const base = {
    models: { terra: { instanceId: "codex", model: "gpt-6.1-terra" }, flash: { instanceId: "opencode", model: "deepseek/deepseek-flash" } },
    hunters: [{ name: "terra", model: "terra" }, { name: "flash", model: "flash" }],
    repos: [{ name: "r", project: "/tmp/r", github: "o/r", test: { command: ["true"] } }],
  };
  assert.throws(() => wf.parseConfig({ ...base, skeptics: ["terra"] }), /hunter "terra" \(family codex\) has no skeptic from another model family/);
  assert.doesNotThrow(() => wf.parseConfig({ ...base, skeptics: ["terra", "flash"] }));
});

test("a repeated issue step finds its own issue by the marker, never a stranger's", async (t) => {
  fixture(t);
  const sameTitle = "clamp ignores its lower bound";
  const { T3, log } = fakeT3({
    openIssues: [{ displayKey: "#9", key: "9", title: sameTitle, url: "https://github.com/o/r/issues/9" } as any],
    agent: (name) => {
      if (name === "hunt-flash-1") return { summary: "s", inspected: [], findings: [finding(REPRODUCER)] };
      if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
      return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "low", title: sameTitle };
    },
  });
  install(T3);
  // #9 has the same title but was written by a person: a new issue is filed.
  const first = await runBody(wf.huntWorkflow, { repo: "fixture", hunters: ["flash-1", "terra"] });
  assert.equal(log.issues.length, 1);
  assert.equal(first.value.findings[0].status, "filed");
  assert.equal(log.starts[0].payload.issue.number, 101);
});

test("hunters see decided findings as known and refuted ones as disputed; failures are forgotten", async (t) => {
  fixture(t);
  const { T3, log, kv } = fakeT3({
    agent: (name) => {
      if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
      throw new Error(`unexpected ${name}`);
    },
  });
  install(T3);
  const put = (id: string, status: string) =>
    kv.set(`maintainerd/fixture/finding/${id}`, JSON.stringify({ id, title: `title ${id}`, path: "lib.mjs", symbol: "f", finder: "terra", status, issue: null, at: 1, reason: `why ${id}` }));
  put("a", "filed");
  put("b", "refuted");
  put("c", "broken");
  await runBody(wf.huntWorkflow, { repo: "fixture", hunters: ["terra"] });
  const brief = log.agents[0].options.brief as string;
  const known = brief.split("## Already known")[1].split("##")[0];
  const disputed = brief.split("## Examined before")[1].split("##")[0];
  assert.match(known, /title a \(filed/);
  assert.doesNotMatch(known, /title b|title c/);
  assert.match(disputed, /title b \(refuted; lib\.mjs\): why b/);
  assert.doesNotMatch(disputed, /title c/);
});

test("two hunters proving a bug in the same place give one issue that names both", async (t) => {
  fixture(t);
  const twin = { ...REPRODUCER, path: "tests/maintainerd_clamp_twin.test.mjs" };
  const { T3, log, kv } = fakeT3({
    agent: (name) => {
      if (name === "hunt-hydrogen") return { summary: "s", inspected: [], findings: [finding(REPRODUCER, "clamp drops lo")] };
      if (name === "hunt-flash-1") return { summary: "s", inspected: [], findings: [{ ...finding(twin, "clamp lower bound ignored"), path: "./lib.mjs", symbol: " Clamp " }] };
      if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
      return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "medium", title: "" };
    },
  });
  install(T3);
  const { value } = await runBody(wf.huntWorkflow, { repo: "fixture" });
  const status = Object.fromEntries(value.findings.map((found: any) => [found.id, found.status]));
  assert.deepEqual(status, { "r1-hydrogen-1": "filed", "r1-flash-1-1": "corroborated" });
  // Each finding gets its own skeptic; the hint says a peer found the same place.
  assert.deepEqual(log.agents.filter((call) => call.name.startsWith("skeptic-")).map((call) => call.name).sort(), ["skeptic-r1-flash-1-1", "skeptic-r1-hydrogen-1"]);
  assert.match(log.agents.find((call) => call.name === "skeptic-r1-hydrogen-1")?.options.brief, /flash-1 also proved a bug in the same place/);
  assert.equal(log.issues.length, 1);
  assert.match(log.issues[0].body, /Also found independently by flash-1\./);
  assert.ok(log.issues[0].body.includes("tests/maintainerd_clamp_twin.test.mjs"), "the twin's test travels with the issue");
  assert.deepEqual(log.starts[0].payload.finding.also, [{ hunter: "flash-1", model: "flash" }]);
  assert.deepEqual(log.starts[0].payload.finding.files.map((file: any) => file.path), [REPRODUCER.path, twin.path]);
  const scores = stored(kv, "maintainerd/fixture/scores");
  assert.equal(scores["flash-1"].confirmed, 1);
  assert.equal(scores["flash-1"].filed, 0);
  assert.equal(stored(kv, "maintainerd/fixture/finding/r1-flash-1-1").status, "corroborated");
});

test("a refuted finding does not drag down a confirmed one in the same place", async (t) => {
  fixture(t);
  const twin = { ...REPRODUCER, path: "tests/maintainerd_clamp_twin.test.mjs" };
  const { T3, log } = fakeT3({
    agent: (name) => {
      if (name === "hunt-hydrogen") return { summary: "s", inspected: [], findings: [finding(REPRODUCER, "wrong idea about clamp")] };
      if (name === "hunt-flash-1") return { summary: "s", inspected: [], findings: [finding(twin, "clamp ignores lo")] };
      if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
      if (name === "skeptic-r1-hydrogen-1") return { verdict: "refuted", reason: "Wrong expectation.", duplicateOf: "", severity: "low", title: "" };
      return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "medium", title: "" };
    },
  });
  install(T3);
  const { value } = await runBody(wf.huntWorkflow, { repo: "fixture" });
  const status = Object.fromEntries(value.findings.map((found: any) => [found.id, found.status]));
  assert.deepEqual(status, { "r1-hydrogen-1": "refuted", "r1-flash-1-1": "filed" });
  assert.equal(log.issues[0].title, "clamp ignores lo");
});

test("an issue lookup that fails files nothing, and a marked issue is reused", async (t) => {
  fixture(t);
  const agent = (name: string) => {
    if (name === "hunt-flash-1") return { summary: "s", inspected: [], findings: [finding(REPRODUCER)] };
    if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
    return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "low", title: "" };
  };
  const down = fakeT3({ failList: true, agent });
  install(down.T3);
  const failed = await runBody(wf.huntWorkflow, { repo: "fixture", hunters: ["flash-1", "terra"] });
  assert.equal(failed.value.findings[0].status, "publish-failed");
  assert.equal(down.log.issues.length, 0);

  const url = "https://github.com/o/r/issues/55";
  const replay = fakeT3({
    agent,
    openIssues: [{ displayKey: "#55", key: "55", title: "clamp ignores its lower bound", url }],
    issueBodies: { [url]: `${wf.findingMarker("r1-flash-1-1")}base=x -->\nbody` },
  });
  install(replay.T3);
  const reused = await runBody(wf.huntWorkflow, { repo: "fixture", hunters: ["flash-1", "terra"] });
  assert.equal(replay.log.issues.length, 0, "no second issue");
  assert.equal(reused.value.findings[0].issue, url);
  assert.equal(replay.log.starts[0].payload.issue.number, 55);
});

test("merges: no sneaking through a conflict resolution, the net diff, or a broken upstream", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const repro = await wf.commitReproducer(repo, [REPRODUCER], "test: reproduce #1", "refs/maintainerd/issue-1");
  if (repro.verdict !== "reproduced") throw new Error("no reproducer");
  const check = (commit: string) => wf.verifyFix(repo, { reproCommit: repro.commit, commit, files: [REPRODUCER.path], baseline: [] });
  const upstream = fx.worktree(repro.base, { ".github/workflows/ci.yml": "on: push\n", "README.md": "hi\n" }, "upstream ci");
  git(fx.project, "push", "--quiet", "origin", `${upstream.commit}:refs/heads/main`);
  git(fx.project, "fetch", "--quiet", "origin", "main");

  // The merge commit itself changes a workflow file (an "evil merge").
  const evil = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  git(evil.dir, "merge", "--quiet", "--no-commit", "origin/main");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(`${evil.dir}/.github/workflows/ci.yml`, "on: [push, pull_request]\n");
  git(evil.dir, "add", ".");
  git(evil.dir, "commit", "--quiet", "--no-edit");
  assert.match((await check(git(evil.dir, "rev-parse", "HEAD"))).problems.join(" "), /Merge [0-9a-f]+ touches \.github\/workflows\/ci\.yml/);

  // A merge that keeps the branch's version undoes upstream's change in the pull request.
  const revert = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  git(revert.dir, "merge", "--quiet", "-s", "ours", "--no-edit", "origin/main");
  assert.match((await check(git(revert.dir, "rev-parse", "HEAD"))).problems.join(" "), /The pull request touches \.github\/workflows\/ci\.yml/);

  // Upstream's own suite does not run: the merge cannot be verified.
  const brokenUpstream = fx.worktree(upstream.commit, { "tests/zz_broken.test.mjs": BROKEN_TEST.content }, "upstream breaks");
  git(fx.project, "push", "--quiet", "origin", `${brokenUpstream.commit}:refs/heads/main`);
  const merged = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB }, "fix");
  git(merged.dir, "fetch", "--quiet", "origin", "main");
  git(merged.dir, "merge", "--quiet", "--no-edit", "origin/main");
  assert.match((await check(git(merged.dir, "rev-parse", "HEAD"))).problems.join(" "), /does not run to a clear result/);
});

// ---------------------------------------------------------------------------------------------
// Re-check fixes

test("a test that only errors in setup is not proof", async (t) => {
  const fx = fixture(t);
  const setup = {
    path: "tests/maintainerd_setup.test.mjs",
    content: `export function testNeedsFixture() { const e = new Error("fixture 'game' not found"); e.name = "SetupError"; throw e; }\n`,
  };
  const result = await wf.referee(fx.repo(), git(fx.project, "rev-parse", "HEAD"), [setup]);
  assert.equal(result.verdict, "broken");
  assert.match(result.problems.join(" "), /Only setup errors/);
});

test("one hunter's two findings in one function stay two issues", async (t) => {
  fixture(t);
  const second = { ...REPRODUCER, path: "tests/maintainerd_clamp_second.test.mjs" };
  const { T3, log } = fakeT3({
    agent: (name) => {
      if (name === "hunt-flash-1") return { summary: "s", inspected: [], findings: [finding(REPRODUCER, "bug one"), finding(second, "bug two")] };
      if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
      return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "low", title: "" };
    },
  });
  install(T3);
  const { value } = await runBody(wf.huntWorkflow, { repo: "fixture", hunters: ["flash-1", "terra"] });
  assert.deepEqual(value.findings.map((found: any) => found.status), ["filed", "filed"]);
  assert.deepEqual(log.issues.map((issue) => issue.title), ["bug one", "bug two"]);
});

test("a twin of a failed publish is not remembered as settled", async (t) => {
  fixture(t);
  const twin = { ...REPRODUCER, path: "tests/maintainerd_clamp_twin.test.mjs" };
  const { T3, kv } = fakeT3({
    failList: true,
    agent: (name) => {
      if (name === "hunt-hydrogen") return { summary: "s", inspected: [], findings: [finding(REPRODUCER)] };
      if (name === "hunt-flash-1") return { summary: "s", inspected: [], findings: [finding(twin)] };
      if (name.startsWith("hunt-")) return { summary: "s", inspected: [], findings: [] };
      return { verdict: "confirmed", reason: "Real.", duplicateOf: "", severity: "low", title: "" };
    },
  });
  install(T3);
  const { value } = await runBody(wf.huntWorkflow, { repo: "fixture" });
  assert.deepEqual(value.findings.map((found: any) => found.status), ["publish-failed", "publish-failed"]);
  assert.equal(kv.has("maintainerd/fixture/finding/r1-flash-1-1"), false);
  assert.equal(kv.has("maintainerd/fixture/finding/r1-hydrogen-1"), false);
});

test("non-ASCII paths cannot slip past the path rules", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const repro = await wf.commitReproducer(repo, [REPRODUCER], "test: reproduce #1", "refs/maintainerd/issue-1");
  if (repro.verdict !== "reproduced") throw new Error("no reproducer");
  const sneaky = fx.worktree(repro.commit, { "lib.mjs": FIXED_LIB, ".github/workflows/tëst.yml": "on: push\n" }, "fix");
  const result = await wf.verifyFix(repo, { reproCommit: repro.commit, commit: sneaky.commit, files: [REPRODUCER.path], baseline: [] });
  assert.match(result.problems.join(" "), /touches \.github\/workflows\/tëst\.yml/);
});

test("a push onto a branch that moved elsewhere is refused, not forced", async (t) => {
  const fx = fixture(t);
  const repo = fx.repo();
  const base = git(fx.project, "rev-parse", "HEAD");
  const theirs = fx.worktree(base, { "a.txt": "someone else\n" }, "someone pushed");
  git(fx.project, "push", "--quiet", "origin", `${theirs.commit}:refs/heads/maintainerd/issue-5`);
  const ours = fx.worktree(base, { "lib.mjs": FIXED_LIB }, "our fix");
  const refused = await wf.pushCommit(repo, ours.commit, "maintainerd/issue-5");
  assert.equal(refused.ok, false);
  assert.equal(git(fx.origin, "rev-parse", "refs/heads/maintainerd/issue-5"), theirs.commit);
  const onTop = commitMore(theirs.dir, { "lib.mjs": FIXED_LIB }, "builds on it");
  assert.deepEqual(await wf.pushCommit(repo, onTop, "maintainerd/issue-5"), { ok: true });
  assert.equal(git(fx.origin, "rev-parse", "refs/heads/maintainerd/issue-5"), onTop);
});

test("a command that leaves a background process behind still finishes promptly", async () => {
  const started = Date.now();
  const result = await wf.realExec("sh", ["-c", "sleep 30 & echo done"], { timeoutMs: 60_000 });
  assert.equal(result.code, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /done/);
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`);
});
