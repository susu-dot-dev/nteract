import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_CLIENT_FRAME_BYTES,
  PROFILE_KEY_PATTERN,
  agentProfileKey,
  isProfileRecord,
  isValidPictureUrl,
  orgProfileKey,
  parseProfileClientMessage,
  parseProfileServerMessage,
  profileDisplayChanged,
  resolveProfileUpdate,
  userProfileKey,
} from "./profile-subject.ts";

test("derived subject keys are deterministic, opaque 32-hex strings, and namespace-isolated", async () => {
  const userKey = await userProfileKey("user:tailscale:alice@example.com");
  const userKey2 = await userProfileKey("user:tailscale:alice@example.com");
  const agentKey = await agentProfileKey("agent:authsu:019c1234-5678-7000-8000-000000000001");
  const orgKey = await orgProfileKey("authsu", "org-1");
  const otherOrgKey = await orgProfileKey("kilo", "org-1");

  assert.equal(userKey, userKey2);
  for (const key of [userKey, agentKey, orgKey, otherOrgKey]) {
    assert.match(key, PROFILE_KEY_PATTERN);
    assert.ok(!key.includes("alice"));
    assert.ok(!key.includes("org-1"));
  }
  assert.equal(new Set([userKey, agentKey, orgKey, otherOrgKey]).size, 4);

  await assert.rejects(() => userProfileKey(""), RangeError);
  await assert.rejects(() => agentProfileKey(""), RangeError);
  await assert.rejects(() => orgProfileKey("", "org-1"), RangeError);
  await assert.rejects(() => orgProfileKey("authsu", ""), RangeError);
});

test("resolveProfileUpdate preserves prior display/owner fields on null tombstone and detects real diffs", () => {
  const previous = {
    displayName: "Alice",
    pictureUrl: "https://auth.example/a.png",
    removed: false,
    ownerPrincipal: "user:authsu:owner-1",
  };
  const tombstone = resolveProfileUpdate(
    previous,
    { displayName: null, pictureUrl: null, removed: true, ownerPrincipal: null },
    true,
  );
  assert.deepEqual(tombstone, {
    displayName: "Alice",
    pictureUrl: "https://auth.example/a.png",
    removed: true,
    ownerPrincipal: "user:authsu:owner-1",
  });
  assert.equal(profileDisplayChanged(previous, tombstone, true), true);
  assert.equal(profileDisplayChanged(tombstone, tombstone, true), false);

  const clearedActive = resolveProfileUpdate(
    previous,
    { displayName: null, pictureUrl: null, removed: false },
    false,
  );
  assert.deepEqual(clearedActive, { displayName: null, pictureUrl: null, removed: false });
  assert.equal(profileDisplayChanged(previous, clearedActive, false), true);
  assert.equal(profileDisplayChanged(null, clearedActive, false), true);
});

test("isValidPictureUrl allows https, loopback http, and sprite/monogram tokens and rejects unsafe URLs", () => {
  assert.equal(isValidPictureUrl("https://cdn.example/avatar.png"), true);
  assert.equal(isValidPictureUrl("http://127.0.0.1:8787/avatar.png"), true);
  assert.equal(isValidPictureUrl("http://localhost:8787/avatar.png"), true);
  assert.equal(isValidPictureUrl("sprite:cat"), true);
  assert.equal(isValidPictureUrl("monogram:sage:AK"), true);

  for (const bad of [
    "",
    "http://example.com/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "https://user:pass@example.com/a.png",
    "https://example.com/a\n.png",
    `https://example.com/${"a".repeat(2050)}`,
  ]) {
    assert.equal(isValidPictureUrl(bad), false, `expected invalid: ${bad.slice(0, 40)}`);
  }
});

test("client and server wire parsers validate frames and reject malformed payloads", async () => {
  const key = await userProfileKey("user:authsu:alice");

  assert.deepEqual(
    parseProfileClientMessage(
      JSON.stringify({ type: "subscribe", auto: true, grants: ["ppg1.abc"], known: { [key]: 2 } }),
    ),
    {
      type: "subscribe",
      auto: true,
      grants: ["ppg1.abc"],
      known: Object.assign(Object.create(null), { [key]: 2 }),
    },
  );
  assert.deepEqual(
    parseProfileClientMessage(JSON.stringify({ type: "unsubscribe", keys: [key] })),
    {
      type: "unsubscribe",
      keys: [key],
    },
  );
  assert.equal(parseProfileClientMessage("not json"), null);
  assert.equal(
    parseProfileClientMessage(JSON.stringify({ type: "subscribe", known: { bad: 1 } })),
    null,
  );
  assert.equal(
    parseProfileClientMessage(JSON.stringify({ type: "subscribe", known: { [key]: -1 } })),
    null,
  );
  assert.equal(
    parseProfileClientMessage(JSON.stringify({ type: "unsubscribe", keys: ["bad"] })),
    null,
  );

  const record = {
    key,
    kind: "user",
    version: 3,
    displayName: "Alice",
    pictureUrl: null,
    removed: false,
  };
  assert.equal(isProfileRecord(record), true);
  assert.deepEqual(
    parseProfileServerMessage(
      JSON.stringify({ type: "snapshot", profiles: [record], missing: [] }),
    ),
    { type: "snapshot", profiles: [record], missing: [] },
  );
  assert.deepEqual(
    parseProfileServerMessage(JSON.stringify({ type: "update", profiles: [record] })),
    { type: "update", profiles: [record] },
  );
  assert.deepEqual(
    parseProfileServerMessage(JSON.stringify({ type: "error", code: "bad_frame", message: "bad" })),
    { type: "error", code: "bad_frame", message: "bad" },
  );
  assert.equal(
    parseProfileServerMessage(
      JSON.stringify({ type: "update", profiles: [{ ...record, version: 0 }] }),
    ),
    null,
  );
  assert.equal(
    parseProfileServerMessage(
      JSON.stringify({ type: "update", profiles: [{ ...record, ownerPrincipal: "user:x" }] }),
    ),
    null,
  );
  assert.equal(isProfileRecord({ ...record, pictureUrl: "javascript:alert(1)" }), false);
  assert.equal(isProfileRecord({ ...record, pictureUrl: "http://example.com/a.png" }), false);
  assert.equal(isProfileRecord({ ...record, pictureUrl: "sprite:cat" }), true);
  assert.equal(parseProfileClientMessage(""), null);
  assert.equal(parseProfileClientMessage(" ".repeat(MAX_CLIENT_FRAME_BYTES + 1)), null);
});
