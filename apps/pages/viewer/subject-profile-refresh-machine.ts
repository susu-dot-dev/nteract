export type ProfileRefreshState = "waiting" | "loading" | "loading-dirty" | "settled" | "stopped";
export type ProfileRefreshEvent =
  | "retry"
  | "invalidated"
  | "success"
  | "unanswered"
  | "refused"
  | "stop";

/** A hint during a lookup requires one fresh pass, even if that lookup fails. */
export function profileRefreshStep(
  state: ProfileRefreshState,
  event: ProfileRefreshEvent,
): ProfileRefreshState {
  if (event === "stop") return "stopped";
  if (state === "stopped") return state;
  if (event === "invalidated") {
    if (state === "loading" || state === "loading-dirty") return "loading-dirty";
    return "loading";
  }
  if (event === "retry") return state === "waiting" ? "loading" : state;
  if (state === "loading-dirty") return "loading";
  if (state !== "loading") return state;
  return event === "unanswered" ? "waiting" : "settled";
}
