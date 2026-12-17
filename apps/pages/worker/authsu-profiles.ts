/** authsu as a profile source (profiles.ts).
 *
 * A subject's name and picture are read with a grant that may see them: a
 * person's with their own, an agent's with its owner's (authsu answers only
 * the owner), an organization's with a member's (`via`). The token is the
 * exchanged API token of authsu-grant.ts. A subject whose grant holder never
 * signed in, or revoked, is skipped, and Pages shows its stored snapshot.
 *
 * One HTTP call per subject; authsu has no batch read. The caller bounds the
 * count and caches the answers (profiles.ts). */
import { issuerProfilePicture } from "@nteract/session";
import type { Profile, ProfileSource, ProfileSubject } from "./profiles.ts";
import { PROFILE_UNAVAILABLE, subjectKey } from "./profiles.ts";
import { boundedMap } from "./bounded-map.ts";
import { grantConfig } from "./authsu-directory.ts";
import { authsuFetch, discardBody, readLimited } from "./authsu-http.ts";
import {
  authsuApiToken,
  dropApiToken,
  AuthsuGrantMissing,
  AuthsuGrantRevoked,
} from "./authsu-grant.ts";

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

/** How long a profile stays fresh: five minutes. */
export const AUTHSU_PROFILE_TTL_MS = 300_000;
/** How many subjects are read at once. */
export const AUTHSU_PROFILE_CONCURRENCY = 6;

const MAX_NAME_LENGTH = 128;
// authsu ids are UUIDs; an actor id or organization id is put in a URL path.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** The name as Pages accepts one from authsu: trimmed, not empty, not long,
 * and no address (a name that looks like an email would leak one). */
function parseName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && name.length <= MAX_NAME_LENGTH && !/[@＠]/u.test(name) ? name : null;
}

/** What one subject needs from authsu: whose grant, which path, and whether a
 * 404 means the subject is gone. */
function request(subject: ProfileSubject): {
  principal: string;
  path: string;
  gone404: boolean;
} | null {
  if (subject.kind === "person")
    return { principal: subject.principal, path: "/api/profile", gone404: false };
  if (subject.kind === "agent")
    return SAFE_ID.test(subject.actorId)
      ? {
          principal: subject.principal,
          path: `/api/agent/${encodeURIComponent(subject.actorId)}`,
          gone404: true,
        }
      : null;
  return SAFE_ID.test(subject.id)
    ? { principal: subject.via, path: `/api/org/${encodeURIComponent(subject.id)}`, gone404: false }
    : null;
}

/**
 * authsu's profile source for `env`. `fetcher` is injectable for tests.
 */
export function authsuProfiles(env: PagesEnv, fetcher: typeof fetch = fetch): ProfileSource {
  return Object.freeze({
    ttlMs: AUTHSU_PROFILE_TTL_MS,
    async fetch(
      subjects: ProfileSubject[],
    ): Promise<Map<string, Profile | null | typeof PROFILE_UNAVAILABLE>> {
      const out = new Map<string, Profile | null | typeof PROFILE_UNAVAILABLE>();
      let config: ReturnType<typeof grantConfig>;
      try {
        config = grantConfig(env);
      } catch {
        return out;
      }
      const { issuer } = config;

      const one = async (subject: ProfileSubject) => {
        const req = request(subject);
        if (!req) {
          out.set(subjectKey(subject), PROFILE_UNAVAILABLE);
          return;
        }
        let api: Awaited<ReturnType<typeof authsuApiToken>>;
        try {
          api = await authsuApiToken(env, config, req.principal, fetcher);
        } catch (error) {
          // No grant to read with (never signed in, or revoked), or authsu
          // would not exchange: skip, so the snapshot shows.
          if (error instanceof AuthsuGrantMissing || error instanceof AuthsuGrantRevoked)
            out.set(subjectKey(subject), PROFILE_UNAVAILABLE);
          return;
        }
        let response: Response;
        try {
          response = await authsuFetch(fetcher, `${issuer}${req.path}`, {
            headers: { authorization: `Bearer ${api.token}` },
          });
        } catch {
          return;
        }
        if (response.status === 401 || response.status === 403) {
          await discardBody(response);
          // The cached token is no good: drop it so the next read exchanges
          // again. A failure to drop it leaves it to expire by itself.
          await dropApiToken(env, req.principal, api.generation).catch(() => {});
          return;
        }
        if (response.status === 404 && req.gone404) {
          await discardBody(response);
          out.set(subjectKey(subject), null);
          return;
        }
        if (!response.ok) {
          await discardBody(response);
          return;
        }
        let body: Record<string, unknown> | null;
        try {
          const parsed = JSON.parse(await readLimited(response));
          body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
        } catch {
          return;
        }
        if (!body) return;
        const name = parseName(body.name);
        // Pages draws an image URL only; `sprite:` and `monogram:` are not
        // URLs and become null, as does any URL off the issuer's origin.
        const picture = issuerProfilePicture(issuer, body.picture);
        if (name === null && picture === null) {
          out.set(subjectKey(subject), PROFILE_UNAVAILABLE);
          return;
        }
        out.set(subjectKey(subject), { name, picture });
      };

      await boundedMap(subjects, AUTHSU_PROFILE_CONCURRENCY, async (subject) => {
        try {
          await one(subject);
        } catch {
          // One subject never fails the rest.
        }
      });
      return out;
    },
  });
}
