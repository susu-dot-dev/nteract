/**
 * The viewer's lookup of comment authors' live profiles, as a state machine.
 *
 * The gateway answers one batch of up to 50 people and 50 agents. When the
 * identity provider is slow or failing for some of them it answers what it has
 * and sets `profilesPending`: the answer is partial, not final, and the late
 * fetches keep running on the server. This machine decides what the viewer
 * does next, so a partial answer neither ends the lookup nor loops forever.
 *
 *   idle ──start──▶ loading ──answered(complete)──▶ loading (next batch) … ──▶ done
 *                      │  ▲
 *                      │  └────────── timer ─────────┐
 *                      ├─answered(partial, tries left)─▶ waiting
 *                      └─failed(transient, tries left)─▶ waiting
 *
 * `tries` counts retries of the current batch, bounded by MAX_PROFILE_RETRIES,
 * so a provider that never answers costs a fixed number of requests per
 * batch. A batch out of tries is recorded in `incomplete` and the lookup moves
 * on, so later batches are still handled. When the last batch ends with any
 * incomplete, the lookup is `exhausted`, not done: it asks nothing more on its
 * own, but `resume` (the tab gained focus, or the network came back) asks
 * just the incomplete batches again, each with fresh tries. A transient
 * failure out of tries records the batch and every one after it as
 * incomplete, since nothing after it was asked. Any other failure is `failed`.
 * `stop` (the Page or reader changed, or the view unmounted) ends any state.
 *
 * Events: `start` (with the batch count), `answered` (`pending` and the
 * server's `retryAfterMs`), `failed` (`transient`: the request went
 * unanswered), `timer` (the wait ended), `resume`, `stop`.
 * Effects: `request` the batch, `wait` for `ms`. The interpreter
 * (profile-lookup.ts) runs them and feeds the results back.
 */
import { defineMachine, reject } from "../shared/machine.ts";

/** Subjects of each kind per request: the gateway's limit. */
export const PROFILE_BATCH_SIZE = 50;
/** Retries of one batch after a partial answer or a transient failure. */
export const MAX_PROFILE_RETRIES = 4;
const MAX_DELAY_MS = 30_000;
const DEFAULT_DELAY_MS = 1500;

export type ProfileLookupState =
  | { name: "idle" }
  | {
      name: "loading";
      batch: number;
      batches: number;
      tries: number;
      /** Batches left to ask after this one, on a resume. Absent on a first pass. */
      queue?: number[];
      /** Batches that ran out of tries. */
      incomplete?: number[];
    }
  | {
      name: "waiting";
      batch: number;
      batches: number;
      tries: number;
      queue?: number[];
      incomplete?: number[];
    }
  | { name: "exhausted"; batches: number; incomplete: number[] }
  | { name: "done" }
  | { name: "failed" }
  | { name: "stopped" };
export type ProfileLookupEvent =
  | { type: "start"; batches: number }
  | { type: "answered"; pending: boolean; retryAfterMs?: number }
  | { type: "failed"; transient: boolean }
  | { type: "timer" }
  | { type: "resume" }
  | { type: "stop" };
export type ProfileLookupEffect = { type: "request"; batch: number } | { type: "wait"; ms: number };

/** How many requests cover lists of these lengths, `PROFILE_BATCH_SIZE` each. */
export function batchCount(sizes: { principals: number; agents: number; actors: number }): number {
  return Math.ceil(Math.max(sizes.principals, sizes.agents, sizes.actors) / PROFILE_BATCH_SIZE);
}

/** The wait before retry number `tries` (1 first): the server's hint, doubled
 * for each further retry, capped. */
export function retryDelay(tries: number, hintMs: number | undefined): number {
  const base = typeof hintMs === "number" && hintMs > 0 ? hintMs : DEFAULT_DELAY_MS;
  return Math.min(MAX_DELAY_MS, base * 2 ** Math.max(0, tries - 1));
}

const count = (value: Record<string, unknown>, key: string) => {
  const n = value[key];
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
    throw new Error(`${key} must be a non-negative integer`);
};
const list = (value: Record<string, unknown>, key: string, required: boolean) => {
  const items = value[key];
  if (items === undefined && !required) return;
  if (!Array.isArray(items) || !items.every((n) => Number.isSafeInteger(n) && n >= 0))
    throw new Error(`${key} must be a list of batch numbers`);
};
const running = (value: Record<string, unknown>) => {
  count(value, "batch");
  count(value, "batches");
  count(value, "tries");
  list(value, "queue", false);
  list(value, "incomplete", false);
};

type Running = Extract<ProfileLookupState, { name: "loading" | "waiting" }>;
type Result = { state: ProfileLookupState; effects: ProfileLookupEffect[] };

/** The state that asks `batch`, keeping what the pass has recorded. */
const asking = (from: Running, batch: number, incomplete: number[]): Result => ({
  state: {
    name: "loading",
    batch,
    batches: from.batches,
    tries: 0,
    ...(from.queue && { queue: from.queue, incomplete }),
    // A first pass carries `incomplete` only once a batch has run out of tries.
    ...(!from.queue && incomplete.length && { incomplete }),
  },
  effects: [{ type: "request", batch }],
});

/** This batch is over (answered, or out of tries): ask the next, or end. */
function settle(from: Running, incomplete: number[]): Result {
  if (from.queue) {
    const [next, ...queue] = from.queue;
    if (next !== undefined) return asking({ ...from, queue }, next, incomplete);
  } else if (from.batch + 1 < from.batches) {
    return asking(from, from.batch + 1, incomplete);
  }
  return incomplete.length
    ? { state: { name: "exhausted", batches: from.batches, incomplete }, effects: [] }
    : { state: { name: "done" }, effects: [] };
}

export const profileLookupMachine = defineMachine<
  ProfileLookupState,
  ProfileLookupEvent,
  ProfileLookupEffect
>({
  name: "profile-lookup",
  initial: "idle",
  states: ["idle", "loading", "waiting", "exhausted", "done", "failed", "stopped"],
  events: ["start", "answered", "failed", "timer", "resume", "stop"],
  validate: {
    states: {
      loading: running,
      waiting: running,
      exhausted: (value) => {
        count(value, "batches");
        list(value, "incomplete", true);
      },
    },
  },
  transition(state, event) {
    if (event.type === "stop") {
      return { state: { name: "stopped" }, effects: [] };
    }
    if (event.type === "start") {
      if (state.name !== "idle") return reject(state, "already started");
      if (event.batches <= 0) return { state: { name: "done" }, effects: [] };
      return {
        state: { name: "loading", batch: 0, batches: event.batches, tries: 0 },
        effects: [{ type: "request", batch: 0 }],
      };
    }
    if (event.type === "resume") {
      // Only an exhausted lookup resumes; one that is asking or waiting is
      // already doing what a resume would.
      if (state.name !== "exhausted") return reject(state, "nothing to resume");
      const [first, ...queue] = state.incomplete;
      return {
        state: {
          name: "loading",
          batch: first,
          batches: state.batches,
          tries: 0,
          queue,
          incomplete: [],
        },
        effects: [{ type: "request", batch: first }],
      };
    }
    if (event.type === "timer") {
      if (state.name !== "waiting") return reject(state, "no retry is waiting");
      return {
        state: { ...state, name: "loading" },
        effects: [{ type: "request", batch: state.batch }],
      };
    }
    if (state.name !== "loading") return reject(state, "no request is in flight");
    const retry = (hintMs: number | undefined): Result => ({
      state: { ...state, name: "waiting", tries: state.tries + 1 },
      effects: [{ type: "wait", ms: retryDelay(state.tries + 1, hintMs) }],
    });
    const seen = state.incomplete ?? [];
    if (event.type === "answered") {
      if (!event.pending) return settle(state, seen);
      if (state.tries < MAX_PROFILE_RETRIES) return retry(event.retryAfterMs);
      return settle(state, [...seen, state.batch]);
    }
    // failed
    if (!event.transient) return { state: { name: "failed" }, effects: [] };
    if (state.tries < MAX_PROFILE_RETRIES) return retry(undefined);
    // The network is out: nothing after this batch was asked either.
    const rest =
      state.queue ??
      Array.from({ length: state.batches - state.batch - 1 }, (_, i) => state.batch + 1 + i);
    return {
      state: {
        name: "exhausted",
        batches: state.batches,
        incomplete: [...seen, state.batch, ...rest],
      },
      effects: [],
    };
  },
});
