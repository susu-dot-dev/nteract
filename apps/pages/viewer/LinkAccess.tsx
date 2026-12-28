import { useId } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { ROLE_LABELS } from "./sharing-roles.ts";

export type LinkAccessOption = {
  value: string;
  label: string;
  kind?: "organization";
  id?: string;
  disabled?: boolean;
};
export type LinkAccessProjection = {
  selected: string;
  options: LinkAccessOption[];
  role: string | null;
  organization?: { id?: string; name: string; role: string } | null;
  unverified?: boolean;
  expired?: { kind: "organization"; name?: string } | null;
};
export type LinkAccessChange = {
  action: "set_organization_access";
  organization_id: string | null;
  role?: string;
};
export type LinkAccessProps = {
  linkAccess: LinkAccessProjection;
  resource: string;
  busy?: boolean;
  refreshing?: boolean;
  onChange: (change: LinkAccessChange) => void;
  onRefresh: () => void;
};

const ROLE_MAP: Record<string, string> = ROLE_LABELS;

const roleLabel = (role: string | null | undefined) =>
  (role && ROLE_MAP[role]) ?? ROLE_LABELS.viewer;

/**
 * The owner's "Link access" control for a Page or a Project: Restricted, then
 * each organization, from `linkAccess` (`linkAccessProjection` in
 * sharing-projection.ts), and the role the stored audience gives. `resource`
 * names what is shared ("Page" or "Project"). `onChange` receives the sharing
 * action to send: choosing an organization sets it at the stored role or Can
 * view, choosing a role sets it on the stored organization, and Restricted
 * clears it. `onRefresh` reads sharing again after the owner signs in again in
 * another tab.
 */
export function LinkAccess({
  linkAccess,
  resource,
  busy,
  refreshing,
  onChange,
  onRefresh,
}: LinkAccessProps) {
  const id = useId();

  const grant = (option: LinkAccessOption, role: string): LinkAccessChange => ({
    action: "set_organization_access",
    organization_id: option.id ?? null,
    role,
  });

  function choose(selected: string) {
    const option = linkAccess.options.find((candidate) => candidate.value === selected);
    if (!option?.kind)
      return onChange({ action: "set_organization_access", organization_id: null });
    onChange(grant(option, linkAccess.role ?? "viewer"));
  }

  function chooseRole(role: string) {
    const option = linkAccess.options.find((candidate) => candidate.value === linkAccess.selected);
    if (option?.kind) onChange(grant(option, role));
  }
  const currentRole = linkAccess.role;
  return (
    <section className="page-domain-sharing" aria-labelledby={id}>
      <label id={id} htmlFor={`${id}-select`}>
        Link access
      </label>
      <div className="relative">
        <select
          id={`${id}-select`}
          value={linkAccess.selected}
          disabled={busy}
          onChange={(event) => choose(event.target.value)}
        >
          {linkAccess.options.map(({ value, label, disabled }) => (
            <option key={value} value={value} disabled={disabled}>
              {label}
            </option>
          ))}
        </select>
        <ChevronDown
          className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
      </div>
      {currentRole && (
        <>
          <label htmlFor={`${id}-role`}>People</label>
          <div className="relative">
            <select
              id={`${id}-role`}
              className="page-organization-role"
              value={currentRole}
              disabled={busy || linkAccess.unverified}
              onChange={(event) => chooseRole(event.target.value)}
            >
              {Object.entries(ROLE_LABELS).map(([role, label]) => (
                <option key={role} value={role}>
                  {label}
                </option>
              ))}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
        </>
      )}
      <p>
        {linkAccess.organization ? (
          <>
            <strong>{roleLabel(linkAccess.organization.role)}.</strong> Members of{" "}
            {linkAccess.organization.name} who sign in can open the link. They are not added to the
            people list.
          </>
        ) : (
          `Only you and invited people can open this ${resource}.`
        )}
      </p>
      {linkAccess.expired ? (
        <Notice variant="card" tone="warning" role="note" className="page-domain-sharing-note">
          <p>
            Your membership in {linkAccess.expired.name} needs confirming. Sign in again with the
            same account to change this sharing.
          </p>
          {linkAccess.unverified && linkAccess.organization && (
            <p>
              Members of {linkAccess.organization.name} can still open this {resource}. Choose
              Restricted to stop sharing with them.
            </p>
          )}
          <div className="page-domain-sharing-actions">
            <a href="/api/auth/login" target="_blank" rel="noopener noreferrer">
              Sign in again
            </a>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={refreshing || busy}
              onClick={onRefresh}
            >
              Refresh sharing settings
            </Button>
          </div>
        </Notice>
      ) : (
        linkAccess.unverified &&
        linkAccess.organization && (
          <Notice variant="card" tone="warning" role="note" className="page-domain-sharing-note">
            <p>
              You are not a member of {linkAccess.organization.name} now. Its members can still open
              this {resource}. Choose Restricted to stop sharing with them; sharing again needs
              membership in {linkAccess.organization.name}.
            </p>
          </Notice>
        )
      )}
    </section>
  );
}
