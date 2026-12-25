import assert from "node:assert/strict";
import { test } from "node:test";
import { IDENTITY_PROVIDER } from "../identity-provider.ts";
import { formatAgentId, isAgentId, normalizeReadAgentId, parseAgentId } from "./agent-id.ts";
import { authorOf } from "./author.ts";
import { ACTOR_ID_LIMIT } from "./author.ts";

test("agent IDs preserve the provider and opaque upstream ID", () => {
  assert.equal(formatAgentId(IDENTITY_PROVIDER.AUTHSU, "abc"), "agent:authsu:abc");
  assert.equal(formatAgentId(IDENTITY_PROVIDER.AUTHSU, "x:y/%"), "agent:authsu:x%3Ay%2F%25");
  for (const provider of Object.values(IDENTITY_PROVIDER)) {
    for (const providerAgentId of ["abc", "with:colon/%", "agent:authsu:raw", "é"]) {
      const id = formatAgentId(provider, providerAgentId);
      assert.equal(isAgentId(id), true);
      assert.deepEqual(parseAgentId(id), { provider, providerAgentId });
    }
  }
  assert.notEqual(
    formatAgentId(IDENTITY_PROVIDER.AUTHSU, "abc"),
    formatAgentId(IDENTITY_PROVIDER.KILO, "abc"),
  );
});

test("agent IDs reject unknown, malformed and noncanonical values", () => {
  for (const value of [
    null,
    "",
    "abc",
    "agent:unknown:abc",
    "agent:authsu:",
    "agent:authsu:a:b",
    "agent:authsu:a%2fb",
    "agent:authsu:%62ot",
    "agent:authsu:%ZZ",
    "agent:authsu:%ED%A0%80",
  ]) {
    assert.equal(parseAgentId(value), null);
    assert.equal(isAgentId(value), false);
  }
  assert.throws(() => formatAgentId(IDENTITY_PROVIDER.AUTHSU, ""), TypeError);
  assert.throws(() => formatAgentId(IDENTITY_PROVIDER.AUTHSU, "\uD800"), URIError);
});

test("agent IDs fit the existing actor limit without truncation", () => {
  const raw = "x".repeat(ACTOR_ID_LIMIT - "agent:authsu:".length);
  const id = formatAgentId(IDENTITY_PROVIDER.AUTHSU, raw);
  assert.equal(id.length, ACTOR_ID_LIMIT);
  assert.equal(parseAgentId(id).providerAgentId, raw);
  assert.throws(() => formatAgentId(IDENTITY_PROVIDER.AUTHSU, `${raw}x`), RangeError);
  assert.equal(parseAgentId(`${id}x`), null);
});

test("read normalization preserves qualified IDs and qualifies only usable historical IDs", () => {
  assert.equal(normalizeReadAgentId("agent:kilo:a%2Fb"), "agent:kilo:a%2Fb");
  assert.equal(normalizeReadAgentId("old:id/%"), "agent:authsu:old%3Aid%2F%25");
  for (const value of [
    null,
    {},
    "",
    "agent:unknown:x",
    "agent:authsu:%ZZ",
    "agent:authsu:a:b",
    "\uD800",
    "x".repeat(ACTOR_ID_LIMIT),
  ])
    assert.equal(normalizeReadAgentId(value), null);
});

test("new stored authors use only verified actor identity and leave authentication input intact", () => {
  const identity = {
    principal: "u",
    displayName: "Person",
    driver: "Agent",
    actor: { id: "old-id" },
  };
  assert.deepEqual(authorOf(identity, { name: "unverified" }), {
    principal: "u",
    displayName: "",
    driver: "Agent",
    actor: { id: "agent:authsu:old-id" },
  });
  assert.equal(identity.actor.id, "old-id");
  assert.deepEqual(authorOf({ principal: "u" }, { name: "label" }), {
    principal: "u",
    displayName: "",
    driver: "Browser",
    agent: { name: "label" },
  });
  for (const id of [
    "agent:unknown:x",
    "agent:chalkie",
    "agent:authsu:a:b",
    "agent:authsu:%ZZ",
    "agent:authsu:",
  ]) {
    assert.throws(() => authorOf({ principal: "u", actor: { id } }), {
      status: 401,
      code: "actor_invalid",
    });
  }
  for (const id of ["\uD800", "x".repeat(ACTOR_ID_LIMIT)]) {
    assert.deepEqual(authorOf({ principal: "u", actor: { id } }).actor, { id });
  }
});
