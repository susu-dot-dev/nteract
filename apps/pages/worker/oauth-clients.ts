/** Shared public-hostname and egress-configuration helpers. */

export type PagesEnv = import("../types/pages.d.ts").PagesEnv;

const PRIVATE_SUFFIXES = new Set([
  "alt",
  "arpa",
  "corp",
  "home",
  "internal",
  "intranet",
  "invalid",
  "lan",
  "local",
  "localhost",
  "onion",
  "test",
]);

/** Whether a parsed URL's hostname is a public DNS name, never an IP literal. */
export function publicHostname(hostname: string): boolean {
  if (hostname.length > 253) return false;
  const labels = hostname.split(".");
  const last = labels.at(-1);
  return (
    labels.length >= 2 &&
    last !== undefined &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
    /[a-z]/.test(last) &&
    !PRIVATE_SUFFIXES.has(last)
  );
}

/**
 * Whether public-only HTTPS outbound fetching is configured for this deployment.
 */
export function metadataEgressConfigured(env: PagesEnv | null | undefined): boolean {
  return env?.PAGES_OAUTH_METADATA_EGRESS === "public-https";
}
