/** A person's or a verified agent's live picture, read from the
 * `profile-names.ts` store.
 *
 * Kept apart from `profile-names.ts` itself so this React hook stays off the
 * home route's critical path: only the editor-side avatar components
 * (`CommentAvatar.tsx`, `PageActivity.tsx`) import it, both already behind
 * the editor's dynamic import, while `profile-names.ts`'s store is reached
 * from the critical path too (fed by `comment-author-pictures.ts` and
 * `session.ts`'s presence handling). */

import { subjectKey, type ProfileSubject } from "../shared/profile-subject.ts";
import { useLiveProfiles } from "./profile-names.ts";

/** React hook: the live picture for a person or a verified agent actor,
 * re-rendering when it changes. `subject` may be null/undefined while the
 * caller has nothing to look up yet. */
export function useLivePicture(subject: ProfileSubject | null | undefined): string | null {
  const profiles = useLiveProfiles();
  if (!subject) return null;
  return profiles.get(subjectKey(subject))?.picture ?? null;
}
