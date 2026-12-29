/** The sole organization-level role recognized by Pages. */
export type OrganizationRole = "admin";

/** One organization entry supplied by a sign-in directory adapter. */
export type OrganizationEntry = Readonly<{
  id: string;
  name: string;
  role?: OrganizationRole;
}>;

/** Membership evidence supplied by the deployment's sign-in provider. */
export type OrganizationDirectoryAdapter = {
  provider: string;
  namespace: string;
  evidenceSeconds: number;
  memberships: (account: unknown) => {
    organizations: OrganizationEntry[];
  };
};
