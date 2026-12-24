/** Identity providers supported by Pages deployments. */
export const IDENTITY_PROVIDER = Object.freeze({
  AUTHSU: "authsu",
  KILO: "kilo",
  TAILSCALE: "tailscale",
  OIDC: "oidc",
  ANACONDA: "anaconda",
} as const);
export type IdentityProviderId = (typeof IDENTITY_PROVIDER)[keyof typeof IDENTITY_PROVIDER];

const IDENTITY_PROVIDER_IDS: ReadonlySet<string> = new Set(Object.values(IDENTITY_PROVIDER));

export function isIdentityProviderId(value: unknown): value is IdentityProviderId {
  return typeof value === "string" && IDENTITY_PROVIDER_IDS.has(value);
}
