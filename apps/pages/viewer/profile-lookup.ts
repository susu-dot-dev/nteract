/**
 * The interpreter for profile-lookup-machine.ts: it runs the machine's
 * `request` and `wait` effects against the comment-author-pictures route and
 * feeds each answer back as an event.
 *
 * The retry wait is an RxJS `timer` on an injectable scheduler, so tests run
 * it in virtual time. While the lookup is `exhausted`, `focus` and `online`
 * resume it (one event is enough: the listeners are released as soon as it
 * resumes, and re-armed if it exhausts again), so an outage longer than the
 * bounded retries costs nothing until the person comes back.
 *
 * `stop` is the cleanup: it aborts the in-flight request, cancels the timer,
 * releases the listeners and ends the machine, so a Page change, a reader
 * change or an unmounted view never merges a late answer or asks again. The
 * server keeps resolving late subjects on its own (its fetches are held with
 * `waitUntil`), so a retry after a partial answer finds them in its cache.
 */
import {
  EMPTY,
  Subject,
  Subscription,
  asyncScheduler,
  fromEvent,
  map,
  merge,
  switchMap,
  take,
  timer,
} from "rxjs";
import { isUnansweredFailure } from "./request.ts";
import {
  PROFILE_BATCH_SIZE,
  batchCount,
  profileLookupMachine,
  type ProfileLookupEffect,
  type ProfileLookupEvent,
  type ProfileLookupState,
} from "./profile-lookup-machine.ts";

export type ProfileTargets = {
  principals: string[];
  agents: Array<{ principal: string; agent: string }>;
  actors: Array<{ principal: string; actor: string }>;
};
export type ProfileRequestBody = {
  principals: string[];
  agents?: ProfileTargets["agents"];
  actors?: ProfileTargets["actors"];
};
/** What the lookup listens to for a reason to resume: a `window`. */
export type ResumeEvents = Pick<Window, "addEventListener" | "removeEventListener">;

export type ProfileLookup = {
  /** Settles when the machine reaches done, failed or stopped. An exhausted
   * lookup is not over: it may resume, so this stays pending until it ends. */
  done: Promise<void>;
  stop(): void;
  state(): ProfileLookupState;
};

export function runProfileLookup({
  targets,
  request,
  onAnswer,
  onFailed = () => {},
  scheduler = asyncScheduler,
  events = window,
}: {
  targets: ProfileTargets;
  /** Sends one batch; rejects with the request's error. */
  request: (body: ProfileRequestBody, signal: AbortSignal) => Promise<unknown>;
  /** Receives each answer as it arrives, partial or not. */
  onAnswer: (response: unknown, batch: number) => void;
  /** Called once when a request fails in a way a retry can't fix. */
  onFailed?: () => void;
  /** Runs the retry timer; virtual in tests. */
  scheduler?: import("rxjs").SchedulerLike;
  /** Where `focus` and `online` come from. */
  events?: ResumeEvents;
}): ProfileLookup {
  let state: ProfileLookupState = profileLookupMachine.initial;
  let controller: AbortController | null = null;
  const wait$ = new Subject<number | null>();
  const resume$ = new Subject<boolean>();
  const subscriptions = new Subscription();
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));

  // A wait ms from now, replaced by the next wait and cancelled by null.
  subscriptions.add(
    wait$
      .pipe(
        switchMap((ms) => (ms === null ? EMPTY : timer(ms, scheduler))),
        map(() => ({ type: "timer" }) as ProfileLookupEvent),
      )
      .subscribe((event) => dispatch(event)),
  );
  // While exhausted, the first focus or online resumes; armed or not by state.
  subscriptions.add(
    resume$
      .pipe(
        switchMap((armed) =>
          armed
            ? merge(
                fromEvent(events as EventTarget, "focus"),
                fromEvent(events as EventTarget, "online"),
              ).pipe(take(1))
            : EMPTY,
        ),
        map(() => ({ type: "resume" }) as ProfileLookupEvent),
      )
      .subscribe((event) => dispatch(event)),
  );

  const body = (batch: number): ProfileRequestBody => {
    const from = batch * PROFILE_BATCH_SIZE;
    const to = from + PROFILE_BATCH_SIZE;
    const agents = targets.agents.slice(from, to);
    const actors = targets.actors.slice(from, to);
    return {
      principals: targets.principals.slice(from, to),
      ...(agents.length && { agents }),
      ...(actors.length && { actors }),
    };
  };

  function dispatch(event: ProfileLookupEvent) {
    const result = profileLookupMachine.step(state, event);
    if (result.rejected) return;
    state = result.state;
    // The wait and the resume listeners follow the state, not the effects:
    // leaving `waiting` cancels the timer, and only `exhausted` listens.
    if (state.name !== "waiting") wait$.next(null);
    resume$.next(state.name === "exhausted");
    for (const effect of result.effects) run(effect);
    if (state.name === "failed") onFailed();
    if (state.name === "done" || state.name === "failed" || state.name === "stopped") {
      subscriptions.unsubscribe();
      finish();
    }
  }

  function run(effect: ProfileLookupEffect) {
    if (effect.type === "wait") {
      wait$.next(effect.ms);
      return;
    }
    const mine = new AbortController();
    controller = mine;
    request(body(effect.batch), mine.signal).then(
      (response) => {
        if (mine.signal.aborted) return;
        onAnswer(response, effect.batch);
        const pending =
          response !== null &&
          typeof response === "object" &&
          "profilesPending" in response &&
          response.profilesPending !== null &&
          typeof response.profilesPending === "object"
            ? (response.profilesPending as { retryAfterMs?: unknown })
            : null;
        dispatch({
          type: "answered",
          pending: pending !== null,
          ...(pending && typeof pending.retryAfterMs === "number"
            ? { retryAfterMs: pending.retryAfterMs }
            : {}),
        });
      },
      (error) => {
        if (mine.signal.aborted) return;
        dispatch({ type: "failed", transient: isUnansweredFailure(error) });
      },
    );
  }

  dispatch({
    type: "start",
    batches: batchCount({
      principals: targets.principals.length,
      agents: targets.agents.length,
      actors: targets.actors.length,
    }),
  });

  return {
    done,
    state: () => state,
    stop() {
      controller?.abort();
      dispatch({ type: "stop" });
    },
  };
}
