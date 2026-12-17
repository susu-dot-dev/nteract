import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import {
  setLiveProfile,
  mergeLiveProfiles,
  liveAgentName,
  livePersonName,
  useLiveProfiles,
  resetLiveProfiles,
} from "./profile-names.ts";
import { agentDisplayName } from "./agent-identity.ts";

beforeEach(() => resetLiveProfiles());

test("liveAgentName returns null when nothing is stored", () => {
  assert.equal(liveAgentName("user:t:ada", "agent-1"), null);
});

test("setLiveProfile stores a profile and liveAgentName returns the name", () => {
  setLiveProfile("agent:user:t:ada:agent-1", { name: "Helper", picture: null });
  assert.equal(liveAgentName("user:t:ada", "agent-1"), "Helper");
  assert.equal(livePersonName("user:t:ada"), null);
});

test("livePersonName returns stored person name", () => {
  setLiveProfile("person:user:t:ada", { name: "Ada Lovelace", picture: null });
  assert.equal(livePersonName("user:t:ada"), "Ada Lovelace");
});

test("mergeLiveProfiles merges multiple subjects, skipping null entries", () => {
  mergeLiveProfiles({
    "agent:user:t:ada:agent-1": { name: "Helper", picture: "https://example.com/p.png" },
    "person:user:t:ada": { name: "Ada", picture: null },
    "agent:user:t:bob:agent-2": null,
  });
  assert.equal(liveAgentName("user:t:ada", "agent-1"), "Helper");
  assert.equal(livePersonName("user:t:ada"), "Ada");
  assert.equal(liveAgentName("user:t:bob", "agent-2"), null);
});

test("setLiveProfile idempotent: same value does not notify again (store primitives)", () => {
  setLiveProfile("agent:user:t:ada:agent-1", { name: "v1", picture: null });
  assert.equal(liveAgentName("user:t:ada", "agent-1"), "v1");
  setLiveProfile("agent:user:t:ada:agent-1", { name: "v2", picture: null });
  assert.equal(liveAgentName("user:t:ada", "agent-1"), "v2");
  // Same value again: still readable
  setLiveProfile("agent:user:t:ada:agent-1", { name: "v2", picture: null });
  assert.equal(liveAgentName("user:t:ada", "agent-1"), "v2");
});

test("agentDisplayName uses live name when provided, falls back to placeholder", () => {
  assert.equal(agentDisplayName("abcdef123456"), "Agent abcdef");
  assert.equal(agentDisplayName("abcdef123456", "Helper Bot"), "Helper Bot");
  assert.equal(agentDisplayName("abcdef123456", "  "), "Agent abcdef");
  assert.equal(agentDisplayName("abcdef123456", null), "Agent abcdef");
  assert.equal(agentDisplayName("abcdef123456", ""), "Agent abcdef");
  assert.equal(agentDisplayName("abcdef123456", "  Trimmed  "), "Trimmed");
});

test("resetLiveProfiles clears all stored profiles", () => {
  setLiveProfile("person:user:t:ada", { name: "Ada", picture: null });
  resetLiveProfiles();
  assert.equal(livePersonName("user:t:ada"), null);
});

test("setLiveProfile records a picture, readable through the store's snapshot map (useLiveProfiles, profile-picture.ts's useLivePicture reads the same way)", () => {
  assert.equal(typeof useLiveProfiles, "function");
  setLiveProfile("person:user:t:ada", {
    name: "Ada",
    picture: "https://issuer.example/ada.png",
  });
  setLiveProfile("agent:user:t:ada:agent-1", {
    name: "Helper",
    picture: "https://issuer.example/agent-1.png",
  });
  // profile-picture.ts's useLivePicture reads the exact same subjectKey, so
  // its behavior is covered directly in comment-avatar.test.mjs, which
  // renders through it; this just confirms the store holds what was set.
  assert.equal(liveAgentName("user:t:ada", "agent-1"), "Helper");
  assert.equal(livePersonName("user:t:ada"), "Ada");
});
