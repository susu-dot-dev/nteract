import assert from "node:assert/strict";
import { test } from "node:test";
import { actorKey, isAgentAuthor } from "./comment-actor.ts";

const principal = "user:fixture:olive";

test("verified actors include historical unqualified authsu IDs", () => {
  const person = { principal, driver: "Browser" };
  const agent = { principal, driver: "Agent", actor: { id: "agent:authsu:one" } };
  assert.equal(isAgentAuthor(person), false);
  assert.equal(isAgentAuthor({ principal, driver: "Agent" }), false);
  assert.equal(isAgentAuthor({ principal, driver: "Kilo", agent: { name: "Untrusted" } }), false);
  assert.equal(isAgentAuthor({ principal, actor: { id: "one" } }), true);
  assert.equal(isAgentAuthor({ principal, actor: { id: "agent:unknown:one" } }), false);
  assert.equal(isAgentAuthor(agent), true);
  assert.equal(actorKey({ principal, driver: "Kilo" }), actorKey(person));
  assert.notEqual(actorKey(agent), actorKey(person));
  assert.equal(actorKey(agent), actorKey({ principal, actor: { id: "one" } }));
  assert.notEqual(actorKey(agent), actorKey({ ...agent, actor: { id: "agent:authsu:two" } }));
  assert.notEqual(actorKey(agent), actorKey({ ...agent, principal: "user:fixture:other" }));
});
