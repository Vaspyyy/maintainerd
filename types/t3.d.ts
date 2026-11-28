// The globals T3 Code gives a workflow file. T3 itself is untyped here on purpose: the engine
// checks its own options at load time and refuses unknown ones with a clear message.
import type * as effect from "effect";

declare global {
  const T3: any;
  const Effect: typeof effect.Effect;
  const Schema: typeof effect.Schema;
  const Option: typeof effect.Option;
  const Duration: typeof effect.Duration;
  const Schedule: typeof effect.Schedule;
}

export {};
