/** The subject a live display profile (name, picture) describes, and the one
 * key every surface uses for it: `subjectKey`. Worker and viewer code share
 * this module so no code builds a `"person:" + principal` string by hand.
 *
 * `worker/profiles.ts` re-exports these for existing worker imports; new
 * worker and viewer code can import either module. */

export type ProfileSubject =
  | { kind: "person"; principal: string }
  /** `principal` is the agent's owner; `actorId` names the agent. */
  | { kind: "agent"; principal: string; actorId: string }
  /** `via` is a member's principal whose grant may read the organization. */
  | { kind: "organization"; id: string; via: string };

/** What the provider says a subject looks like now. `picture` is an image
 * URL or null (the caller draws initials). */
export type Profile = { name: string | null; picture: string | null };

/**
 * The cache key and wire key: `person:<principal>`, `agent:<owner>:<actorId>`,
 * `org:<id>`. It never includes `via`: an organization's name is the
 * organization's own, whichever member's grant read it.
 */
export function subjectKey(subject: ProfileSubject): string {
  if (subject.kind === "person") return `person:${subject.principal}`;
  if (subject.kind === "agent") return `agent:${subject.principal}:${subject.actorId}`;
  return `org:${subject.id}`;
}
