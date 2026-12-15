import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actorName,
  actorPictureKey,
  actorProfilesSnapshot,
  agentDisplayName,
  setActorProfiles,
  subscribeActorProfiles,
} from "./agent-identity.ts";

test("a verified agent is named by authsu once known, and by the placeholder before", () => {
  const id = "0190a0b0-0000-7000-8000-0000000000b1";
  assert.equal(actorName(id), agentDisplayName(id));
  assert.equal(actorName(id), "Agent 0190a0");
  let told = 0;
  const before = actorProfilesSnapshot();
  const stop = subscribeActorProfiles(() => told++);
  setActorProfiles(new Map([[id, { name: "Release Bot", picture: null }]]));
  assert.equal(actorName(id), "Release Bot");
  assert.equal(told, 1);
  assert.notEqual(actorProfilesSnapshot(), before);
  // A rename replaces; another id is untouched.
  setActorProfiles(new Map([[id, { name: "Renamed Bot", picture: null }]]));
  assert.equal(actorName(id), "Renamed Bot");
  assert.equal(actorName("other-agent"), "Agent other-");
  stop();
  setActorProfiles(new Map());
  assert.equal(told, 2, "an unsubscribed listener is not told");
  assert.notEqual(actorPictureKey(id), actorPictureKey("other"));
});
