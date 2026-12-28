/** Membership evidence supplied by the deployment's sign-in provider. */
export type OrganizationDirectoryAdapter = {
  provider: string;
  namespace: string;
  evidenceSeconds: number;
  memberships: (account: unknown) => {
    organizations: Array<{ id: string; name: string }>;
  };
};
