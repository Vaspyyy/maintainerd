// A stand-in for the T3 workflow API, so the real workflow bodies run in tests with real Effect,
// real git and a scripted cast of agents. It runs steps directly (no journal, no replay).
import { Duration, Effect, Option, Schedule, Schema } from "effect";

export type AgentCall = { name: string; options: any };

export type Script = {
  /** What an agent step returns as its value. Throw to make the agent fail. */
  agent?: (name: string, options: any) => unknown;
  /** The owner's answer to a question, or undefined for no answer. */
  ask?: (name: string, options: any) => { choice: string; reason?: string } | undefined;
  /** Where a pull request stands after a wait, or undefined for a timeout. */
  prWait?: (name: string, options: any) => { state: string; checks: string; mergeability: string; url?: string } | undefined;
  openIssues?: { displayKey: string; title: string; key?: string; url?: string }[];
  /** Issue bodies by URL, as `issues.read` returns them. */
  issueBodies?: Record<string, string>;
  /** Make `issues.list` fail, as a GitHub hiccup would. */
  failList?: boolean;
};

export type Stop = { _tag: "WorkflowStop"; reason: string; skipped: boolean };

export const ISSUE_STATES = [
  { category: "open", name: "Open" },
  { category: "closed", name: "Closed", closeReason: "completed" },
  { category: "closed", name: "Closed as not planned", closeReason: "not_planned" },
];

const toError = (error: unknown) => (error instanceof Error ? error : new Error(String(error)));

export function fakeT3(script: Script = {}) {
  const log = {
    steps: [] as string[],
    agents: [] as AgentCall[],
    asks: [] as { name: string; options: any }[],
    issues: [] as any[],
    comments: [] as { url: string; body: string }[],
    states: [] as { url: string; state: string }[],
    starts: [] as { workflow: string; payload: any; options: any }[],
    titles: [] as string[],
    waits: [] as string[],
  };
  const kv = new Map<string, string>();
  const stop = (reason: string, skipped = false) => Effect.fail({ _tag: "WorkflowStop", reason, skipped } satisfies Stop);

  const agent = (name: string, options: any) =>
    Effect.tryPromise({
      try: async () => {
        log.agents.push({ name, options });
        const value = await script.agent?.(name, options);
        return { value, thread: options.thread ?? { threadId: `thread-${name}` } };
      },
      catch: toError,
    });

  const entry = (key: string) => {
    const read = () => (kv.has(key) ? Option.some(JSON.parse(kv.get(key) as string)) : Option.none());
    return {
      key,
      get: Effect.sync(read),
      set: (value: unknown) => Effect.sync(() => void kv.set(key, JSON.stringify(value))),
      delete: Effect.sync(() => void kv.delete(key)),
      update: (change: (current: any) => unknown) =>
        Effect.sync(() => {
          const next = change(read());
          if (next === undefined) {
            kv.delete(key);
            return Option.none();
          }
          kv.set(key, JSON.stringify(next));
          return Option.some(JSON.parse(JSON.stringify(next)));
        }),
    };
  };

  const T3 = {
    workflow: (name: string, options: any, body: any) => ({ name, version: options.version, options, body, triggers: options.triggers ?? [] }),
    step: Object.assign(
      (name: string, _options: unknown, effect: any) => Effect.suspend(() => (log.steps.push(name), effect)),
      {
        try: (name: string, _options: unknown, effect: any) =>
          Effect.suspend(() => {
            log.steps.push(name);
            return effect.pipe(
              Effect.map((value: unknown) => ({ outcome: "done", value })),
              Effect.catch((error: any) => Effect.succeed({ outcome: "failed", reason: error?.message ?? String(error) })),
            );
          }),
      },
    ),
    agent: Object.assign(agent, {
      try: (name: string, options: any) =>
        agent(name, options).pipe(
          Effect.map((result: any) => ({ outcome: "done", ...result })),
          Effect.catch((error: any) => Effect.succeed({ outcome: "failed", reason: error.message })),
        ),
    }),
    ask: (name: string, options: any) =>
      Effect.sync(() => {
        log.asks.push({ name, options });
        const answer = script.ask?.(name, options);
        return answer === undefined ? Option.none() : Option.some(answer);
      }),
    store: {
      entry: (key: string, _schema: unknown) => entry(key),
      entries: (prefix: string, _schema: unknown) =>
        Effect.sync(() =>
          [...kv.entries()]
            .filter(([key]) => key.startsWith(prefix))
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => ({ key, value: JSON.parse(value) })),
        ),
      transaction: (effect: any) => effect,
    },
    issues: {
      list: (_query: unknown) => (script.failList ? Effect.fail(new Error("GitHub is down")) : Effect.succeed(script.openIssues ?? [])),
      create: (input: any) =>
        Effect.sync(() => {
          log.issues.push(input);
          const number = 100 + log.issues.length;
          return { key: String(number), displayKey: `#${number}`, url: `https://github.com/o/r/issues/${number}` };
        }),
      read: (issue: { url: string }) =>
        Effect.sync(() => ({ url: issue.url, body: script.issueBodies?.[issue.url] ?? "", state: { category: "open", name: "Open" }, states: ISSUE_STATES })),
      comment: (issue: { url: string }, body: string) => Effect.sync(() => void log.comments.push({ url: issue.url, body })),
      setState: (issue: { url: string }, state: string) => Effect.sync(() => void log.states.push({ url: issue.url, state })),
    },
    pullRequests: {
      wait: (name: string, _pr: unknown, options: any) =>
        Effect.sync(() => {
          log.waits.push(name);
          const standing = script.prWait?.(name, options);
          return standing === undefined ? Option.none() : Option.some(standing);
        }),
    },
    start: (workflow: { name: string }, payload: unknown, options: unknown) =>
      Effect.sync(() => {
        log.starts.push({ workflow: workflow.name, payload, options });
        return { runId: `run-${log.starts.length}` };
      }),
    within: (_pool: string, _options: unknown, body: any) => body,
    title: (text: string) => Effect.sync(() => void log.titles.push(text)),
    tags: () => Effect.void,
    stop: (reason: string) => stop(reason),
    skip: (reason: string) => stop(reason, true),
    every: (interval: string) => ({ kind: "schedule", every: interval }),
    daily: (time: string) => ({ kind: "schedule", daily: time }),
    Tick: Schema.Struct({ scheduledAt: Schema.String }),
  };
  return { T3, log, kv };
}

/** Puts T3 and the Effect globals where the workflow file expects them. */
export function install(T3: unknown) {
  Object.assign(globalThis, { T3, Effect, Schema, Option, Duration, Schedule });
}

/** Runs a workflow body: its value, or how it stopped. */
export async function runBody(definition: { body: (input: any, run: { id: string }) => any }, input: unknown): Promise<{ value: any; stop: Stop | undefined }> {
  return Effect.runPromise(
    Effect.match(definition.body(input, { id: "test-run" }) as Effect.Effect<unknown, unknown>, {
      onSuccess: (value) => ({ value, stop: undefined }),
      onFailure: (error: any) => {
        if (error?._tag === "WorkflowStop") return { value: undefined, stop: error as Stop };
        throw error instanceof Error ? error : new Error(`The workflow failed: ${JSON.stringify(error)}`);
      },
    }),
  );
}
