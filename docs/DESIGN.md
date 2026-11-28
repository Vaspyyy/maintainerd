# Design

## From version 1 to version 2

Version 1 (September 2026) was a Python daemon of about 5,800 lines. It drove the Codex CLI directly, kept its own SQLite state, Git bare repositories and worktrees, minted GitHub App tokens for three bot identities, ran "Hydra" scout pools, and had its own implementation, review and revision protocol. In its one day of real use it filed about 30 bugs on hoi4-agent-sdk and got 23 fix PRs merged, so the idea worked. Most of the machinery, though, was things T3 Code now does natively, and some of it clashed with how the owner works today (a PR readiness watcher now reviews and merges every PR).

Version 2 keeps the idea and drops the machinery:

| Version 1 built | Version 2 uses |
| --- | --- |
| A daemon loop, locks, worker pools, crash recovery | T3 workflows: durable runs with a journal, pools, retries, schedules |
| A Codex CLI adapter and sandbox flags | T3 agent steps: any T3 provider and model, each in a thread you can open |
| Bare repositories and its own worktree management | T3 worktree workspaces for agents; short-lived `git worktree` checkouts for the referee |
| SQLite memory and run artifacts | T3's workflow store and run history |
| Three GitHub Apps with private keys | The owner's `gh` and git logins; the PR note says who did what |
| A model "core" that validated scout claims by reading them | A deterministic referee that runs the claim's failing test, then a cross-family skeptic |
| Its own peer review and revision loop | The PR readiness watcher and CI; maintainerd feeds their verdicts back to the fixer |
| Owner approval by a magic phrase in an issue comment | A T3 question with three answers |

## The pipeline, and why each stage exists

1. **Prepare** (step): fetch the branch, pick the commit every agent will look at, work out what changed since the last round, which files the fleet has not looked at for longest, the open issues, recent findings, and the owner's lessons.
2. **Hunt** (5 agents in parallel): each hunter gets its own worktree at that commit, a lens, the coverage picture and the known issues. It may only add test files. It returns findings with the full content of each test.
3. **Referee** (step, no model): for each finding, a fresh detached checkout, the test files written in, the test command run on them. Only "failed" counts, and "failed" needs a non-zero exit plus the name of a failing test (an assertion; a test that only errors in setup proves nothing). "Passed" means the claim is wrong or the test does not test it. "Broken" (an exit code the config marks as not-run, a timeout, a signal, or a non-zero exit with no failing test name) means the test itself is wrong. Paths must be new files inside the test folders, never through a symbolic link, and are written exclusively.
4. **Skeptic** (agent): a model from another family than the hunter gets the claim, the test, the referee's output and the known issues, and is asked to refute it. This is where "the test asserts the wrong thing" and "that is documented behavior" get caught, which no amount of running the test can catch.
5. **Publish** (two steps): the issue, with the test and its output as proof, then a `maintainerd-bug` run keyed by the issue URL. The issue step first looks for an open issue with the same title that carries this finding's hidden marker, so repeating the step after a crash never files twice.
6. **Remember** (step): coverage, the registry of findings, the scoreboard, the last base commit. Outcomes that say nothing about the bug (a skeptic that timed out, a failed publish) are not remembered. A dry run remembers nothing.

For each filed bug, `maintainerd-bug`:

1. **Asks** the owner (unless `autoFix`). "Not a bug" closes the issue as not planned and stores the reason as a lesson. No answer changes nothing.
2. **Reproduces** on the newest branch: if the test passes now, someone fixed it meanwhile and the issue is closed. Otherwise the test is committed on top of the branch (`test: reproduce #N`), with a private ref so git never collects it.
3. **Baseline**: the full suite on the branch, so the fix is only blamed for new failures.
4. **Fix** (agent): the fixer's worktree starts at the reproducer commit. It commits; it does not push.
5. **Verify** (step): every commit between the reproducer commit and the fixer's commit is checked, because the push carries all of them: none may touch the reproducer, an existing test file or a protected path (`.github/`, test configuration), and merges may only bring in the upstream branch. A merge's own conflict resolution (files that match none of its parents) and the net diff the pull request will show against upstream follow the same rules. Paths are read NUL-separated, so unusual file names cannot dodge them. Then, in a clean checkout, the reproducer must pass (by name, when `passedPattern` is set) and the suite must have no failures beyond the baseline (widened by the upstream branch's own failures when the fixer merged it). Rejected commits go back to the same thread with the reasons, up to `maxFixAttempts`. Commits that were never pushed may be rewritten; pushed ones may not.
6. **Push and open the PR** (steps, retried twice): the controller pushes the verified commit to `maintainerd/issue-N` and opens the PR with `gh`. The PR shows the proof: the reproducer commit fails, the fix commit passes. If the remote branch has moved in a way the commit does not build on (someone pushed, GitHub's "Update branch"), nothing is pushed and the run stops with that reason: the pull request is the owner's from then on.
7. **Watch** (waits): until checks settle. Failing checks (a blocked readiness review counts, since T3 reads GitHub's combined status) or a conflict go back to the fixer thread, get verified again (now also: it must build on what is already pushed), and are pushed as a fast-forward. Merged or closed ends the run and updates the scoreboard.

At most two fixers work at once across all bug runs (a T3 pool), since each verification runs the full suite.

## Choices worth knowing

- **One file.** T3 reloads a workflow file when its text changes; an imported helper would stay stale. Tests import the same file with a fake `T3`.
- **The install copies, it does not link.** A symlink into a checkout would change the live workflow whenever that checkout switches branches, and T3 must keep old versions registered while their runs are unfinished.
- **The fleet runs one hunt at a time** (`concurrency: 1` on `maintainerd-hunt`), so two repositories never put ten agents and two test suites on the machine at once.
- **Lenses rotate by round number.** Round `r` gives hunter `i` lens `(i + r) mod lenses`, so every hunter sees every lens over time and no two hunters share one in a round.
- **Skeptic choice is a hash of the finding id** over the eligible models, so a replay picks the same skeptic.
- **Issues and PRs use the owner's identity.** That keeps the PR readiness watcher's trust model unchanged: it reviews owner PRs and merges them when ready, exactly as for the owner's own work.

## Known limits

- Agents run with the configured T3 runtime mode (default `full-access`). Their briefs forbid pushing and editing existing files, and the controller checks everything it pushes, but an agent could still ignore its brief inside its own checkout. Use trusted repositories.
- The referee runs model-written tests on the host.
- T3 creates a worktree and a `t3/...` branch for every hunter, skeptic and fixer thread, like for any other T3 thread. Clean them up the way you clean up other T3 threads.
- A bug that cannot be shown by a test (documentation, performance, UI) is out of scope by design.
- The fake T3 checks orchestration, not model quality, T3's own behavior or GitHub. The live check is a dry run.
