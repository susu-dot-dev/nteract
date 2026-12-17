// Clearing the module-level live-profile store (profile-names.ts) when a
// PageSession opens a different Page, or when it closes, so names and
// pictures left from one Page never show briefly under another's authors.
import test from "node:test";
import assert from "node:assert/strict";
import "fake-indexeddb/auto";
import { PageSession } from "./session.ts";
import { livePersonName, resetLiveProfiles, setLiveProfile } from "./profile-names.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Opens a session with `start()` stubbed to do nothing: the constructor
 * (and its live-profile ownership) runs for real, but no native sync starts. */
async function openStub(t, pageId) {
  t.mock.method(PageSession.prototype, "start", async function () {});
  const session = await PageSession.open(pageId);
  t.after(() => session.close());
  return session;
}

test("opening a session for a new Page clears live profiles left from a prior one", async (t) => {
  resetLiveProfiles();
  t.after(() => resetLiveProfiles());
  const first = await openStub(t, "page-a");
  setLiveProfile("person:user:ada", { name: "Ada Lovelace", picture: null });
  assert.equal(livePersonName("user:ada"), "Ada Lovelace");
  // A different Page opening clears what the first Page's store held.
  const second = await openStub(t, "page-b");
  assert.equal(livePersonName("user:ada"), null, "the prior Page's live profile is gone");
  setLiveProfile("person:user:bob", { name: "Bob Ng", picture: null });
  assert.equal(livePersonName("user:bob"), "Bob Ng");
  await first.close();
  await second.close();
});

test("opening a session for the same Page again does not clear the store", async (t) => {
  resetLiveProfiles();
  t.after(() => resetLiveProfiles());
  const first = await openStub(t, "page-c");
  setLiveProfile("person:user:ada", { name: "Ada Lovelace", picture: null });
  // Reopening the same pageId (e.g. a reload after an access change) is not
  // "a different Page": the cache survives.
  const second = await openStub(t, "page-c");
  assert.equal(livePersonName("user:ada"), "Ada Lovelace");
  await first.close();
  await second.close();
});

test("closing a session clears the live-profile store it owns", async (t) => {
  resetLiveProfiles();
  t.after(() => resetLiveProfiles());
  const session = await openStub(t, "page-d");
  setLiveProfile("person:user:ada", { name: "Ada Lovelace", picture: null });
  assert.equal(livePersonName("user:ada"), "Ada Lovelace");
  await session.close();
  await session.closeSettled();
  await tick();
  assert.equal(livePersonName("user:ada"), null, "closing the owning session clears the store");
});

test("closing a session that no longer owns the store (a newer Page already took it) leaves the newer Page's profiles alone", async (t) => {
  resetLiveProfiles();
  t.after(() => resetLiveProfiles());
  const first = await openStub(t, "page-e");
  setLiveProfile("person:user:ada", { name: "Ada Lovelace", picture: null });
  const second = await openStub(t, "page-f");
  setLiveProfile("person:user:bob", { name: "Bob Ng", picture: null });
  // The first session's belated close must not wipe the second Page's store.
  await first.close();
  await first.closeSettled();
  await tick();
  assert.equal(livePersonName("user:bob"), "Bob Ng", "the newer Page's profile survives");
  await second.close();
});
