import assert from "node:assert/strict";
import { test } from "node:test";
import { profileRefreshStep } from "./subject-profile-refresh-machine.ts";

test("profile refresh transitions cover every state and event", () => {
  const events = ["retry", "invalidated", "success", "unanswered", "refused", "stop"];
  const cases = {
    waiting: ["loading", "loading", "waiting", "waiting", "waiting", "stopped"],
    loading: ["loading", "loading-dirty", "settled", "waiting", "settled", "stopped"],
    "loading-dirty": ["loading-dirty", "loading-dirty", "loading", "loading", "loading", "stopped"],
    settled: ["settled", "loading", "settled", "settled", "settled", "stopped"],
    stopped: ["stopped", "stopped", "stopped", "stopped", "stopped", "stopped"],
  };
  for (const [state, expected] of Object.entries(cases))
    for (const [index, event] of events.entries())
      assert.equal(profileRefreshStep(state, event), expected[index], `${state}: ${event}`);
});
