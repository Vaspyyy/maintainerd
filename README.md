# maintainerd

**A bug-hunting fleet that runs inside [T3 Code](https://github.com/pingdotgg/t3code) as a workflow.** Five hunters on three different models look for bugs in your repositories. A bug only counts when it comes with a test that fails. A model from a different family then tries to prove the claim wrong. What survives becomes a GitHub issue, and after one click from you, a pull request with the fix.

```text
every 6 hours, per repository
  5 hunters, in parallel, each in its own checkout, each with a different lens
     GPT-6.1 Terra · Gemini 4 Hydrogen · DeepSeek V4.1 Flash 1017 ×3
        │  "here is a bug, and here is a test that fails because of it"
        ▼
  referee (plain code, no model): runs the test in a clean checkout
        │  must fail cleanly; a test that passes or cannot run is dropped
        ▼
  skeptic (a model from another family): tries to refute it
        │  wrong expectation? wrong test? duplicate? nobody would hit it?
        ▼
  GitHub issue with the failing test as proof
        ▼
  you: "Fix it" / "Not a bug" (with a reason) / "Leave it open"
        ▼
  fixer (GPT-6.1 Terra) fixes it in its own checkout and commits
        ▼
  referee again: every commit builds on the reproducer and leaves it, existing
  tests, test configuration and .github/ alone; the reproducer passes by name;
  no test that passed before fails now
        ▼
  controller pushes the branch and opens the pull request
        ▼
  CI or review blocks it? back to the same fixer thread, verify, push again
        ▼
  your PR readiness watcher (or you) merges it
```

Every agent runs as a normal T3 thread, so you can open any hunter, skeptic or fixer and read what it did. Runs survive restarts: T3 keeps a journal of every step and picks up where it stopped.

## Why it is shaped like this

- **Proof, not opinions.** Version 1 let a "core" model judge scouts' claims by reading them. Now a claim must carry a test that fails on the current branch, and plain code checks that. Models argue; a failing test doesn't.
- **Disagreement on purpose.** The skeptic always comes from a different model family than the hunter, so one model's blind spot can't confirm itself.
- **Spread out, without fixed roles.** Each round every hunter gets a different lens (round trips, edge cases, contracts, composition, failure paths, cross-module agreement), and the lenses rotate. With more hunters than lenses, some share one. Hunters also see what the fleet looked at recently and what changed since the last round.
- **Memory that is earned.** The fleet remembers what each hunter inspected, every finding and how it ended, and a scoreboard per hunter. Hunters see settled findings as "known" and findings a skeptic argued against as "disputed" (worth reporting again only with new evidence). Only your decisions become lessons: a "Not a bug" with a reason is shown to every hunter afterwards. A model's opinion never becomes a rule.
- **The controller holds the keys.** Agents never push, open issues or open pull requests. The workflow verifies every commit it is about to push and pushes it itself, only as a fast-forward. Nothing is ever force-pushed, and maintainerd never merges a pull request.
- **No quota.** A round that finds nothing is a good round.

## What you need

- T3 Code with **Settings → Labs → Workflows** turned on.
- The providers in T3: Codex (GPT-6.1 Terra), Antigravity (Gemini 4 Hydrogen) and OpenCode with DeepSeek (DeepSeek V4.1 Flash 1017). Any model T3 can run works; see the configuration below.
- Each repository registered as a T3 project, with `git` and `gh` logged in for it.
- A command that runs the repository's tests from a clean checkout (see "Test command").
- Node 24 or newer only to work on maintainerd itself.

## Install

```sh
git clone https://github.com/Vaspyyy/maintainerd.git
cd maintainerd
sh scripts/install.sh
```

`install.sh` copies `workflows/maintainerd.ts` into `~/.t3/workflows/`, where T3 loads it within seconds, and creates `~/.config/maintainerd/fleet.json` from `fleet.example.json` with the fleet switched off. Run it again after every update.

Then edit `~/.config/maintainerd/fleet.json`: fill in your repositories (next section), try a dry run, and set `"enabled": true` when you like what you see.

## Test command

The referee runs each reproducer, and later the whole suite, in a fresh checkout. So the command must test the code in its working directory, not an installed copy. For a Python project with a `src/` layout, a small venv with the test dependencies plus `PYTHONPATH=src` does that:

```sh
python3 -m venv ~/.local/share/maintainerd/venvs/my-library
~/.local/share/maintainerd/venvs/my-library/bin/pip install pytest hypothesis
```

```json
"test": {
  "command": ["~/.local/share/maintainerd/venvs/my-library/bin/python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "-rfEp"],
  "env": { "PYTHONPATH": "src" },
  "brokenExitCodes": [2, 3, 4, 5],
  "failedPattern": "^FAILED (\\S+)",
  "errorPattern": "^ERROR (\\S+)",
  "passedPattern": "^PASSED (\\S+)",
  "timeoutSeconds": 900
}
```

- `command` gets the test files appended, or nothing for the whole suite. `-rfEp` makes pytest name every failed, erroring and passed test.
- A run counts as **failed** only when it exits non-zero *and* names a failing test (`failedPattern`) or an erroring one (`errorPattern`). `brokenExitCodes` (for pytest: interrupted, internal error, usage error, nothing collected), a timeout, a signal, or a non-zero exit with no test name all count as **broken**: the tests did not run to a clear result.
- A reproducer is proof only when one of its tests **fails** (an assertion). A test that only errors (a missing fixture, a bad import) proves nothing and counts as broken.
- Failures and errors both count against a fix, but only tests that passed before: the names let maintainerd tell old failures from new ones.
- `passedPattern` (optional, strongly recommended) makes a fix prove that the reproducer's tests passed by name, so a fix that merely skips them is caught. Without it, the protected paths (below) are the only guard against a fix that switches tests off.
- A timeout stops the command's whole process tree.

## Use it

Start a dry run (hunts, referees and skeptics run for real, but nothing is filed and the fleet's memory does not change):

```sh
t3 workflow start maintainerd-hunt --key "my-library-try-1" --input '{"repo":"my-library","dryRun":true}'
```

(`t3` is `~/.t3/bin/t3` if you have not installed it on your PATH.) Add `"hunters":["terra","flash-1"]` to the input to run only some hunters.

Watch it in T3: open **Workflows** from the command palette, or `t3 workflow list` and `t3 workflow show <run id>`. Each hunter, skeptic and fixer is a thread you can open.

Once `"enabled": true`, the `maintainerd` workflow wakes every 30 minutes and starts a hunt for each repository whose last hunt is older than `huntEveryHours`. Ticks with nothing to do are skipped and hidden.

When a bug is filed, its `maintainerd-bug` run asks you in T3 whether to fix it (`t3 workflow questions` lists open questions). "Not a bug" needs a reason; the issue is closed as not planned and the reason is shown to every hunter from then on. Without an answer within `approvalTimeoutDays`, nothing happens: silence is not approval. Set `"autoFix": true` on a repository to skip the question.

## Configuration

`~/.config/maintainerd/fleet.json` (or the file `$MAINTAINERD_CONFIG` names). The workflow reads it at the start of every run, so changes apply to the next run without reinstalling.

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | The clock starts hunts only while this is true. |
| `huntEveryHours` | `6` | Time between hunts of one repository. |
| `models` | | Name → `{ instanceId, model, label, options }`. `instanceId` and `model` are T3's provider and model ids; `options` are the model's T3 options, such as `{ "reasoningEffort": "high" }`. `label` is the public name used in issues and PRs. A model's family is its provider, or for OpenCode the vendor part of the model id, unless you set `family`. |
| `hunters` | | `{ name, model }` for each hunter. Names appear in issues and the scoreboard. |
| `skeptics` | first two models | Models that may play skeptic. Each finding gets one from another family than its hunter. |
| `fixer` | first model | The model that writes fixes. |
| `lenses` | six built in | The focus areas that rotate between hunters. |
| `runtimeMode` | `full-access` | T3 runtime mode for every agent. Narrower modes stop and wait for approvals. |
| `maxFindingsPerHunter` | `3` | Findings per hunter per round. |
| `hunterTimeoutMinutes`, `skepticTimeoutMinutes`, `fixerTimeoutMinutes` | `45`, `20`, `90` | How long one agent turn may take. |
| `maxFixAttempts` | `3` | Times the fixer may retry after the referee rejects a commit. |
| `maxPrRevisions` | `3` | Times the fixer may revise a blocked pull request. |
| `approvalTimeoutDays` | `14` | How long the "Fix it?" question waits. |
| `repos[]` | | `name`, `project` (the T3 project's folder), `github` (`owner/name`), `remote` (`origin`), `branch` (`main`), `testDirs` (`["tests"]`), `protectedPaths` (default: `.github/` plus the files that decide how tests run in Python, JavaScript/TypeScript and Rust projects, such as `conftest.py`, `pyproject.toml`, `package.json`, `jest.config.*`, `vitest.config.*`, `Makefile`, `Cargo.toml`; paths ending in `/` are folders, others are file names anywhere), `reproducerExample`, `test` (above), `autoFix` (`false`), `labels` (`[]`, must exist on GitHub), `enabled` (`true`). |

## What it remembers

The fleet keeps its memory in T3's workflow store, under `maintainerd/<repo>/`: `coverage` (who inspected which file, when), `finding/<id>` (every finding and how it ended), `lessons` (your "Not a bug" reasons), `scores` (per hunter: rounds, proposed, reproduced, confirmed, filed, fixed, merged, rejected), `round`, `lastBase` and `lastHunt`. Read it with `t3 workflow store list`, and delete a key with `t3 workflow store delete <key>`.

## Boundaries

- Hunters and skeptics only add test files in their own checkouts. The fixer commits in its own checkout and may rewrite only commits that were never pushed. None of them may push, open issues or open pull requests; their briefs say so, and the controller checks every commit before pushing it. The agents still run with the runtime mode you configure, so they could ignore their brief: point maintainerd only at repositories you trust them with.
- The referee runs tests that models wrote, on this machine. Same rule: trusted repositories only.
- No force-push, no rewriting of pushed history, no merging of pull requests. A fixer may merge the upstream branch into its branch to resolve a conflict, and nothing else. No commit may touch the reproducer, an existing test file, or a protected path.
- A blocked readiness review counts as a failing check (T3 reads GitHub's combined status), so it sends the pull request back to the fixer like failing CI does.
- Issues and pull requests are created with your own `gh` login, so they show as yours, with a note at the top that says who did what.

## Develop

```sh
npm ci
npm test        # the real workflow bodies against a fake T3, real git and a tiny fixture repository
npm run check   # TypeScript
```

The workflow is one file because T3 reloads a workflow file when its own text changes, not when a file it imports changes. Read [AGENTS.md](AGENTS.md) before changing it, and [docs/DESIGN.md](docs/DESIGN.md) for why it works this way.
