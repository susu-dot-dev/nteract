import assert from "node:assert/strict";
import { test } from "node:test";
import { authsuProfiles } from "./authsu-profiles.ts";
import { deleteSandbox, updateAgent, updateProfile } from "./authsu-writes.ts";

// Writes that reach authsu, and the drop that follows, are covered with a live
// token in authsu-signin.test.mjs. Here: nothing is sent without a deployment
// that uses authsu, and an invalid value is refused before anything is sent.
const AGENT = "0190a0b0-0000-7000-8000-00000000b001";
const SANDBOX = "0190a0b0-0000-7000-8000-00000000c0c0";
const identity = { principal: "user:authsu:0190a0b0-0000-7000-8000-00000000a0a1" };

test("a deployment without authsu sends nothing, and invalid values are refused first", async () => {
  const calls = [];
  const fetcher = async (url, init) => (calls.push({ url: String(url), init }), Response.json({}));
  const options = { fetcher, table: authsuProfiles({ fetcher }) };
  const env = {};
  for (const call of [
    () => updateAgent(env, identity, AGENT, { name: "Bot" }, options),
    () => updateProfile(env, identity, { name: "Ada" }, options),
    () => deleteSandbox(env, identity, SANDBOX, options),
  ])
    assert.deepEqual(await call(), { ok: false, reason: "unauthorized" });
  for (const edit of [
    {},
    { name: "" },
    { name: "x".repeat(129) },
    { picture: 3 },
    { addLabels: "a" },
  ])
    assert.equal((await updateAgent(env, identity, AGENT, edit, options)).reason, "invalid");
  assert.equal((await updateProfile(env, identity, {}, options)).reason, "invalid");
  assert.equal(
    (await updateAgent(env, identity, "../x", { name: "a" }, options)).reason,
    "invalid",
  );
  assert.equal((await deleteSandbox(env, identity, "a/b", options)).reason, "invalid");
  assert.equal(calls.length, 0);
});
