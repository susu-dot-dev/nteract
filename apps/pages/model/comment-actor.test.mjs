import assert from "node:assert/strict";
import { test } from "node:test";
import { actorKey, isAgentAuthor } from "./comment-actor.mjs";

const principal = "user:fixture:olive";

test("an author is an agent only when it carries a verified actor", () => {
  // The driver is the host's label and never decides it.
  for (const driver of ["Browser", "Agent", "API", "Claude Code", "", undefined])
    assert.equal(isAgentAuthor({ principal, driver }), false, String(driver));
  assert.equal(isAgentAuthor({ principal, driver: "Agent", actor: { id: "agent-1" } }), true);
  for (const actor of [{}, { id: "" }, { id: 7 }, { id: "a", extra: 1 }, "agent", null])
    assert.equal(isAgentAuthor({ principal, actor }), false, JSON.stringify(actor));
  assert.equal(isAgentAuthor(undefined), false);
});

test("an actor is the account's person, or one agent id acting for it", () => {
  const person = actorKey({ principal, driver: "Browser" });
  assert.equal(actorKey({ principal, displayName: "Olive" }), person);
  assert.notEqual(actorKey({ principal: "user:fixture:gus", driver: "Browser" }), person);
  const agent = actorKey({ principal, actor: { id: "agent-1" } });
  assert.notEqual(agent, person);
  assert.equal(actorKey({ principal, driver: "Kilo", actor: { id: "agent-1" } }), agent);
  assert.notEqual(actorKey({ principal, actor: { id: "agent-2" } }), agent);
});
