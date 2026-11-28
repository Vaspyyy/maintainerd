# Working on maintainerd

maintainerd is a bug-hunting fleet that runs as a T3 Code workflow. Keep it small and understandable: one workflow file, one example config, tests, docs.

## Shape

- `workflows/maintainerd.ts` is the whole product: the `maintainerd` clock, `maintainerd-hunt` (one round on one repository) and `maintainerd-bug` (one confirmed bug, from approval to merged fix). Keep it one self-contained file: T3 reloads a workflow file when its own text changes, not when an imported file changes.
- T3 provides the globals `T3`, `Effect`, `Schema`, `Option`, `Duration` and `Schedule`. Only Node built-ins may be imported at runtime. `import type` is fine.
- Use erasable TypeScript only (no enums, namespaces or parameter properties): T3 runs the file with Node's type stripping. `npm run check` enforces this.

## Durable-run rules (T3 replays a body after a restart)

- Everything that touches the outside world or changes over time runs inside `T3.step`: git, the test command, `gh`, `Date.now()`, the store, GitHub issues, starting runs. The body itself must be deterministic given step results.
- Step and agent names are unique within a run and derived from data (`referee-${id}`), never from counters that could differ on replay.
- Step results must be plain JSON (use `plain()`); no `undefined` inside.
- Changing the order or names of steps in a body changes what a replay expects. Register the new body under a higher `version`, keep the old version until its runs have ended, then remove it.
- Don't wrap `T3.within` pools inside `Effect.all`: pool place names are claimed at run time. Use the workflow's `concurrency` or `Effect.all`'s own limit.

## Safety rules

- Agents never push, open issues or open pull requests. The workflow (the controller) verifies each commit with `verifyFix` and pushes it itself, only as a fast-forward. No force-push, no history rewrite, no merges, no edits under `.github/`.
- Proof before publication: a finding becomes an issue only after the referee saw its test fail cleanly on the branch and a skeptic from another model family confirmed it.
- Only the owner's decisions become lessons. A model's observation is never a rule. Silence is not approval: a question that times out changes nothing.
- No quotas. A round with no findings is a valid outcome.
- Diversity comes from rotating lenses and shared coverage, not permanent roles.
- Keep dedupe bookkeeping private. Issue bodies mention only what is materially relevant.
- Commands run with argument lists through `io.exec`, never a shell string. Never print or store credentials; `git` and `gh` use the owner's existing logins.

## Tests

- `npm test` runs the real workflow bodies against the fake T3 in `tests/fake-t3.ts`, with real git and the fixture repository in `tests/fixture.ts`. Agents are scripted fakes.
- `npm run check` type-checks everything.
- Fakes prove the orchestration, not model quality, live GitHub behavior or T3 itself. Say so when reporting. After changing the workflow, install it (`sh scripts/install.sh`) and run a dry run (README) before calling it done.
- Keep README commands in sync with the code and the `t3` CLI.
