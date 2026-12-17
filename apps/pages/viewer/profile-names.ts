/** Live display profiles for named subjects, keyed by subjectKey.
 *
 * A module-level Map fed by comment-author-pictures.ts (after the DO admits
 * visible authors) and presence (agent entries with a `profile` field). The
 * store is page-local: it is never persisted and re-fetching is harmless.
 *
 * This is the single source for a person's or a verified agent's picture in
 * the viewer: `CommentAvatar` and `PageActivity` read both, through
 * `useLivePicture` in `profile-picture.ts` (kept in its own module so that
 * React hook stays off the home route's critical path; this module, the
 * store itself, is small and already on it through
 * `comment-author-pictures.ts` and `session.ts`). The viewer's own picture
 * still comes from the `ViewerProfile` context, and an unverified agent's
 * registered avatar still comes from `useCommentAuthorPictures`'s map.
 *
 * Consumers call `useLiveProfiles()` to get the current snapshot and re-render
 * when it changes, or call the synchronous helpers (`liveAgentName`,
 * `livePersonName`) when they already have a render cycle driven by another
 * store.
 */

import { useSyncExternalStore } from "react";
import { subjectKey } from "../shared/profile-subject.ts";

export type LiveProfile = { name: string | null; picture: string | null };

type Listeners = Set<() => void>;

const store = new Map<string, LiveProfile>();
const listeners: Listeners = new Set();
let snapshot = new Map<string, LiveProfile>();

function notifyAll() {
  snapshot = new Map(store);
  for (const fn of listeners) fn();
}

/** Record or update a live profile for `key` (a subjectKey string). Notifies
 * subscribers only when the value changes. */
export function setLiveProfile(key: string, profile: LiveProfile): void {
  const prev = store.get(key);
  if (prev && prev.name === profile.name && prev.picture === profile.picture) return;
  store.set(key, profile);
  notifyAll();
}

/** Record live profiles from a `profiles` map (subjectKey -> {name, picture}).
 * Any entry that is null/undefined is skipped. */
export function mergeLiveProfiles(
  profiles: Record<string, { name?: string | null; picture?: string | null } | null | undefined>,
): void {
  let changed = false;
  for (const [key, value] of Object.entries(profiles)) {
    if (!value) continue;
    const p: LiveProfile = { name: value.name ?? null, picture: value.picture ?? null };
    const prev = store.get(key);
    if (!prev || prev.name !== p.name || prev.picture !== p.picture) {
      store.set(key, p);
      changed = true;
    }
  }
  if (changed) notifyAll();
}

/** Returns the current snapshot Map; stable reference between changes. */
function getSnapshot() {
  return snapshot;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** React hook: returns the live profile map and re-renders on updates. */
export function useLiveProfiles(): ReadonlyMap<string, LiveProfile> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Synchronous lookup: the live name for a verified agent actor, or null. */
export function liveAgentName(principal: string, actorId: string): string | null {
  return store.get(subjectKey({ kind: "agent", principal, actorId }))?.name ?? null;
}

/** Synchronous lookup: the live name for a person, or null. */
export function livePersonName(principal: string): string | null {
  return store.get(subjectKey({ kind: "person", principal }))?.name ?? null;
}

/** For tests: reset the store. */
export function resetLiveProfiles(): void {
  store.clear();
  snapshot = new Map();
}
