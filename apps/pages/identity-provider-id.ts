/** Identity provider supported by this Pages deployment (authsu only). */
export const IDENTITY_PROVIDER = Object.freeze({
  AUTHSU: "authsu",
} as const);
export type IdentityProviderId = (typeof IDENTITY_PROVIDER)[keyof typeof IDENTITY_PROVIDER];

export function isIdentityProviderId(value: unknown): value is IdentityProviderId {
  return value === IDENTITY_PROVIDER.AUTHSU;
}
