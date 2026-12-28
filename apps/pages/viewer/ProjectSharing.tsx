import { exceptionMessage } from "./error-message.ts";
import { useContext, useEffect, useEffectEvent, useId, useReducer, useRef, useState } from "react";
import { defer } from "rxjs";
import { Mail, Share2 } from "lucide-react";
import { CurrentAccess, nativePrimitives } from "@nteract/sharing-panel";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/notice";
import { copyLinkPath } from "../shared/routes.ts";
import {
  agentPolicyToPreset,
  isPeopleRole,
  type AgentPolicy,
  type AgentPolicyPresetId,
  type PeopleRole,
} from "../shared/agent-policy.ts";
import { sessionTitle, type TitleSessionLike } from "./address-slug.ts";
import type { SharingReceipt } from "./response-values.ts";
import { ROLE_LABELS } from "./sharing-roles.ts";
import {
  type DirectMemberNameEntry,
  directMemberLabel,
  duplicateDirectMemberNames,
  emailInvitationNote,
  linkAccessProjection,
} from "./sharing-projection.ts";
import { MemberPicker } from "./MemberPicker.tsx";
import { ViewerProfile } from "./ProfilePicture.tsx";
import { PermissionsSection, SaveIndicator, SharingActions } from "./SharingSections.tsx";
import "./sharing-panel.css";

export type SharingAccessRow = import("@nteract/sharing-panel").SharingAccessRow;
export type SharingInviteScope = keyof typeof ROLE_LABELS;
export type SharingPrimitives =
  import("@nteract/sharing-panel").SharingPrimitives<SharingInviteScope>;
export type ProjectAccessRow = SharingAccessRow & { principal?: string };
export type ProjectAccessMember = {
  role: string;
  displayName?: string | null;
  email?: string | null;
  imageUrl?: string | null;
};
export type ProjectAccessInvite = {
  id: string;
  email: string;
  role: string;
  expiresAt: number;
};
export type ProjectAccessValue = {
  revision: number;
  owner?: { principal?: string; displayName?: string | null; imageUrl?: string | null };
  members?: Record<string, ProjectAccessMember>;
  invites?: readonly ProjectAccessInvite[];
  memberSearch?: boolean;
  emailInvitationsClaimable?: boolean;
  individualSharing?: boolean;
  standaloneSharing?: boolean;
  agentPolicy?: AgentPolicy | null;
  agentPolicyPreset?: AgentPolicyPresetId | null;
  agentDefaultRole?: "viewer" | "commenter" | "editor" | null;
  peopleRole?: PeopleRole | null;
  organizationOptions?: { id: string; name: string }[];
  organizationProof?: Record<string, unknown> | null;
  organizationAccess?: { id: string; name: string; role: string } | null;
  organizationAccessOwnerVerified?: boolean;
  domainOptions?: readonly unknown[];
  domainProof?: Record<string, unknown> | null;
  domainView?: { domain?: unknown; role?: unknown } | null;
  domainViewOwnerVerified?: boolean;
};
export type ProjectSharingRequest = {
  action: string;
  expected_revision: number;
  nonce: string;
  email?: string;
  role?: string | null;
  principal?: string;
  invite_id?: string;
  organization_id?: string | null;
  member_id?: string;
  domain?: string | null;
  preset?: AgentPolicyPresetId;
  policy?: AgentPolicy;
};
export type ProjectSharingTarget = "visibility" | "people" | "agents" | "members";
export type ProjectSharingState =
  | { name: "idle"; value: null }
  | { name: "loading"; value: null }
  | {
      name: "saving";
      value: ProjectAccessValue;
      request: ProjectSharingRequest;
      target?: ProjectSharingTarget;
    }
  // The host applied `request`; the access list is being read again.
  | {
      name: "refreshing";
      value: ProjectAccessValue;
      request: ProjectSharingRequest;
      target?: ProjectSharingTarget;
    }
  | {
      name: "ready";
      value: ProjectAccessValue;
      message: string;
      error?: string;
      target?: ProjectSharingTarget | null;
    }
  | { name: "failed"; value: null; error: string };
export type ProjectSharingEvent =
  | { type: "load" }
  | { type: "save"; request: ProjectSharingRequest }
  | { type: "saved" }
  | { type: "loaded"; value: ProjectAccessValue }
  | { type: "failed"; error: string };
export type ProjectSharingProject = {
  project_id: string;
  role: string;
  title?: string | null;
};
export type ProjectSharingSession = {
  pageId?: string | null;
  canManageAccess?: boolean;
  previewScreen?: (signal: AbortSignal) => Promise<Blob>;
  snapshot?: () => { title?: string } | null | undefined;
  identity?: {
    principal?: string;
    displayName?: string | null;
    email?: string | null;
    picture?: string | null;
  } | null;
  authRequired?: boolean;
};
export type ProjectSharingTool = {
  (operation: "get_project_access", args: Record<string, unknown>): Promise<ProjectAccessValue>;
  (operation: "manage_project_access", args: Record<string, unknown>): Promise<SharingReceipt>;
};
export type ProjectSharingProps = {
  project: ProjectSharingProject;
  session?: ProjectSharingSession | null;
  tool: ProjectSharingTool;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: boolean;
  returnFocus?: import("react").RefObject<HTMLElement | null> | null;
  panelRef?: import("react").RefObject<HTMLElement | null> | null;
  triggerRef?: import("react").RefObject<HTMLButtonElement | null> | null;
};

const ROLE_MAP: Record<string, string> = ROLE_LABELS;

function requestTarget(
  request: ProjectSharingRequest,
  value: ProjectAccessValue | null | undefined,
): ProjectSharingTarget {
  if (request.action === "set_agent_policy" || request.action === "set_agent_default_role")
    return "agents";
  if (request.action === "set_organization_access") {
    if (
      typeof request.organization_id === "string" &&
      value?.organizationAccess?.id === request.organization_id
    )
      return "people";
    return "visibility";
  }
  if (request.action === "set_domain_view") {
    if (typeof request.domain === "string" && value?.domainView?.domain === request.domain)
      return "people";
    return "visibility";
  }
  return "members";
}

export function projectSharingTransition(
  state: ProjectSharingState,
  event: ProjectSharingEvent,
): ProjectSharingState {
  const pending =
    state.name === "loading" || state.name === "saving" || state.name === "refreshing";
  if (event.type === "load" && !pending) return { name: "loading", value: null };
  if (event.type === "save" && state.name === "ready")
    return {
      name: "saving",
      value: state.value,
      request: event.request,
      target: requestTarget(event.request, state.value),
    };
  if (event.type === "saved" && state.name === "saving")
    return {
      name: "refreshing",
      value: state.value,
      request: state.request,
      target: state.target,
    };
  if (event.type === "loaded" && (state.name === "loading" || state.name === "refreshing"))
    return {
      name: "ready",
      value: event.value,
      message: state.name === "refreshing" ? "Project access updated." : "",
      target: state.name === "refreshing" ? (state.target ?? null) : null,
    };
  if (event.type === "failed" && pending) {
    if (state.name === "saving")
      return {
        name: "ready",
        value: state.value,
        message: "",
        error: event.error,
        target: state.target ?? null,
      };
    return {
      name: "failed",
      value: null,
      error:
        state.name === "refreshing"
          ? "Project access updated, but the members could not be reloaded."
          : event.error,
    };
  }
  return state;
}

const ROLE_OPTIONS = Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }));

const primitives: SharingPrimitives = {
  ...nativePrimitives,
  ScopeSelect: ({ id, value, onValueChange }) => (
    <select
      id={id}
      value={value}
      onChange={(event) => {
        const next = event.target.value as SharingInviteScope;
        onValueChange(next);
      }}
    >
      {ROLE_OPTIONS.map(({ value: optionValue, label }) => (
        <option key={optionValue} value={optionValue}>
          {label}
        </option>
      ))}
    </select>
  ),
};

const row = (
  value: Partial<ProjectAccessRow> & {
    id: string;
    kind: ProjectAccessRow["kind"];
    label: string;
    badge: string;
  },
): ProjectAccessRow => ({
  detail: "",
  title: value.label,
  stateLabel: null,
  stateTone: null,
  removable: false,
  ...value,
});

/**
 * Rows for the shared panel. The owner row comes from the signed-in identity:
 * only the owner reads the ACL, so the viewer is the owner. Members carry
 * `role` so the panel renders their role picker; invites are revoke-only.
 */
export function projectAccessRows(
  value: ProjectAccessValue | null | undefined,
  identity: ProjectSharingSession["identity"],
  now: number = Date.now(),
): ProjectAccessRow[] {
  if (!value) return [];

  const members = Object.entries(value.members ?? {}).filter(([, member]) =>
    Object.hasOwn(ROLE_LABELS, member.role),
  );
  const hasOwnerDisplayName = Boolean(value.owner && Object.hasOwn(value.owner, "displayName"));
  const ownerDisplayName = hasOwnerDisplayName
    ? value.owner?.displayName?.trim() || null
    : identity?.displayName?.trim() || null;
  const nameEntries: DirectMemberNameEntry[] = ownerDisplayName
    ? [{ principal: value.owner?.principal ?? identity?.principal, displayName: ownerDisplayName }]
    : [];
  for (const [principal, { displayName }] of members) {
    if (displayName) nameEntries.push({ principal, displayName });
  }
  const duplicateNames = duplicateDirectMemberNames(nameEntries);

  const rows: ProjectAccessRow[] = [
    row({
      id: "owner",
      kind: "acl",
      imageUrl: value.owner?.imageUrl ?? identity?.picture ?? null,
      label: ownerDisplayName || "You",
      detail: identity?.email || "",
      badge: "Owner",
    }),
  ];
  for (const [principal, member] of members) {
    rows.push(
      row({
        id: principal,
        kind: "acl",
        imageUrl: member.imageUrl ?? null,
        principal,
        ...directMemberLabel(principal, member, { duplicateNames }),
        badge: ROLE_MAP[member.role],
        role: member.role,
        removable: true,
      }),
    );
  }
  for (const invite of value.invites ?? []) {
    const expired = invite.expiresAt <= now;
    rows.push(
      row({
        id: invite.id,
        kind: "invite",
        label: invite.email,
        detail: expired ? "Invite expired" : "Waiting for them to open the Project",
        badge: ROLE_MAP[invite.role] || "Access unavailable",
        stateLabel: expired ? "Expired" : "Pending",
        stateTone: expired ? null : "pending",
        removable: true,
      }),
    );
  }
  return rows;
}

const description = (project: ProjectSharingProject, owner: boolean): string => {
  if (owner) return "People and agents can open every Page in this Project.";
  if (project.role === "unknown") return "Loading Project access…";
  const role = ROLE_MAP[project.role];
  return `${role ? `${role}.` : "Project access unavailable."} Only the Project owner can manage members.`;
};

/**
 * Project ACLs are separate from a Page's direct grants. No email lookup.
 */
export function ProjectSharing({
  project,
  session,
  tool,
  open,
  onOpenChange,
  trigger = true,
  returnFocus,
  panelRef,
  triggerRef,
}: ProjectSharingProps) {
  const initialState: ProjectSharingState = { name: "idle", value: null };
  const [state, dispatch] = useReducer(projectSharingTransition, initialState);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<SharingInviteScope>("viewer");
  const [copyStatus, setCopyStatus] = useState("");
  const [editingVisibility, setEditingVisibility] = useState(false);
  const [showAgentLevels, setShowAgentLevels] = useState(false);
  const dialogId = useId();

  const panel: import("react").RefObject<HTMLElement | null> = useRef(null);

  const root: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const button: import("react").RefObject<HTMLButtonElement | null> = useRef(null);
  const owner = project.role === "owner" && !session?.authRequired;
  useEffect(() => {
    setEditingVisibility(false);
    setShowAgentLevels(false);
  }, [project.project_id, open]);
  useEffect(() => {
    if (open && owner) dispatch({ type: "load" });
    if (open) panel.current?.focus();
  }, [open, owner]);
  useEffect(() => {
    if (
      !owner ||
      (state.name !== "loading" && state.name !== "saving" && state.name !== "refreshing")
    )
      return;
    const { project_id } = project;
    const step = async (): Promise<ProjectSharingEvent> => {
      if (state.name !== "saving")
        return { type: "loaded", value: await tool("get_project_access", { project_id }) };
      await tool("manage_project_access", { project_id, ...state.request });
      return { type: "saved" };
    };
    const subscription = defer(step).subscribe({
      next: (event) => {
        if (state.name === "saving" && state.request.action === "invite") setEmail("");
        dispatch(event);
      },
      error: (error) => {
        const message = exceptionMessage(error ?? "");
        dispatch({ type: "failed", error: message });
      },
    });
    return () => subscription.unsubscribe();
  }, [state, owner, project.project_id, tool]);
  const dismiss = useEffectEvent(() => onOpenChange(false));
  const escape = useEffectEvent(() => close());
  useEffect(() => {
    if (!open) return;

    const outside = (event: Event) => {
      const target = event.target as Node | null;
      if (!root.current?.contains(target)) dismiss();
    };
    // Document-level: a button that disables mid-save drops focus to <body>,
    // and Escape must still close the panel.

    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") escape();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", key);
    };
  }, [open]);
  // The member picker's pending grant: resolved true when the save it
  // started is applied, whether or not the list then reloads, and false when
  // it fails.

  const picking: import("react").RefObject<((applied: boolean) => void) | null> = useRef(null);
  useEffect(() => {
    if (!picking.current || (state.name !== "refreshing" && state.name !== "failed")) return;
    picking.current(state.name === "refreshing");
    picking.current = null;
  }, [state.name]);

  const pick = (change: {
    organization_id: string;
    member_id: string;
    role: string;
  }): Promise<boolean> =>
    new Promise((resolve) => {
      if (state.name !== "ready") return resolve(false);
      picking.current = resolve;
      save({ action: "grant_organization_member", ...change });
    });

  const save = (change: Omit<ProjectSharingRequest, "expected_revision" | "nonce">) => {
    if (!state.value) return;
    setCopyStatus("");
    dispatch({
      type: "save",
      request: {
        ...change,
        expected_revision: state.value.revision,
        nonce: crypto.randomUUID(),
      },
    });
  };
  const close = () => {
    onOpenChange(false);
    (trigger ? button : returnFocus)?.current?.focus();
  };
  const copyLink = async () => {
    try {
      const title =
        sessionTitle(session as TitleSessionLike | null | undefined) ?? project.title ?? null;
      await navigator.clipboard.writeText(
        new URL(copyLinkPath(project.project_id, location.href, title), location.origin).href,
      );
      setCopyStatus("Project link copied.");
    } catch {
      setCopyStatus("Could not copy the Project link.");
    }
  };
  const request = state.name === "saving" || state.name === "refreshing" ? state.request : null;
  // Non-null for every save: the panel disables each row's role menu while
  // this is set. A save that names no principal or invitation (link access,
  // an organization grant) reads as its action.
  const busyAction = request
    ? request.action === "invite"
      ? "invite"
      : (request.principal ?? request.invite_id ?? request.action)
    : null;
  const failed = state.name === "failed";
  // Only the owner reads the Project's access, so a loaded value is the
  // owner's: its organization choices are theirs to manage.
  const linkAccess =
    owner && state.value
      ? linkAccessProjection({ ...state.value, access: { canManageAccess: true } })
      : null;
  const sharedAudienceName = linkAccess?.organization?.name ?? linkAccess?.domain ?? null;
  const stateMessage = state.name === "ready" ? state.message : "";
  const saveError = state.name === "ready" ? (state.error ?? "") : "";
  const activeTarget =
    state.name === "saving" || state.name === "refreshing"
      ? (state.target ?? null)
      : state.name === "ready" && (state.message || state.error)
        ? (state.target ?? null)
        : null;
  const inlineStatus = (target: ProjectSharingTarget) => {
    if (activeTarget !== target) return null;
    if (state.name === "saving" || state.name === "refreshing") {
      return <SaveIndicator state="saving" />;
    }
    if (state.name === "ready" && state.message) {
      return <SaveIndicator state="saved" />;
    }
    return null;
  };
  const showBottomMessage =
    failed ||
    Boolean(saveError) ||
    (activeTarget === "members" && (Boolean(request) || Boolean(stateMessage))) ||
    copyStatus.startsWith("Could not");
  const bottomMessage =
    (failed && state.error) ||
    saveError ||
    (copyStatus.startsWith("Could not") ? copyStatus : "") ||
    (activeTarget === "members" ? (request ? "Updating Project access…" : stateMessage) : "");
  const copied = copyStatus === "Project link copied.";
  const organizations = state.value?.organizationOptions ?? [];
  const viewer = useContext(ViewerProfile);
  const ownerIdentity =
    session?.identity || viewer?.picture
      ? {
          ...session?.identity,
          picture: session?.identity?.picture ?? viewer?.picture ?? null,
        }
      : session?.identity;
  const rows = owner ? projectAccessRows(state.value, ownerIdentity) : [];
  const hasDirectCollaborators = rows.length > 1;
  const isPrivate = !sharedAudienceName && !hasDirectCollaborators;
  const showVisibilityEditor = Boolean(
    linkAccess && (editingVisibility || linkAccess.expired || linkAccess.unverified),
  );
  const loadingAccess =
    project.role === "unknown" || (owner && ["idle", "loading"].includes(state.name));
  const showCurrentAccess =
    owner &&
    !failed &&
    state.value !== null &&
    (state.value.individualSharing !== false || rows.length > 1);
  const hasAgentPolicy = Boolean(
    owner && !failed && (state.value?.agentPolicy || state.value?.agentPolicyPreset),
  );
  const inviteReady = state.name === "ready" && !!email.trim();
  const inviteId = `${dialogId}-invite`;
  const showIndividualNote =
    owner && !failed && state.value !== null && state.value.individualSharing !== false;
  return (
    <div className="page-sharing" ref={root}>
      {trigger && (
        <button
          ref={(node) => {
            button.current = node;
            if (triggerRef) triggerRef.current = node;
          }}
          type="button"
          className="subtle-button"
          aria-haspopup="dialog"
          aria-controls={dialogId}
          aria-expanded={open}
          onClick={() => onOpenChange(!open)}
        >
          <Share2 size={17} aria-hidden="true" />
          <span>Share</span>
        </button>
      )}
      {open && (
        <section
          className="page-sharing-popover project-sharing-panel"
          role="dialog"
          aria-label="Share Project"
          id={dialogId}
          tabIndex={-1}
          ref={(node) => {
            panel.current = node;
            if (panelRef) panelRef.current = node;
          }}
        >
          <div className="share-overview">
            {owner && !failed && state.value ? (
              <header className="project-visibility">
                <p>
                  {sharedAudienceName ? (
                    <>
                      This project is shared with <strong>{sharedAudienceName}</strong>.
                    </>
                  ) : hasDirectCollaborators ? (
                    <>
                      This project is <strong>shared</strong> with specific people.
                    </>
                  ) : (
                    <>
                      This project is <strong>private</strong>.
                    </>
                  )}{" "}
                  {linkAccess && !showVisibilityEditor && (
                    <button
                      type="button"
                      className="project-visibility-change"
                      aria-expanded={false}
                      onClick={() => setEditingVisibility(true)}
                    >
                      Change?
                    </button>
                  )}
                  {inlineStatus("visibility")}
                </p>
              </header>
            ) : (
              <header className="share-heading">
                <div>
                  <h2>Share Project</h2>
                  <p>{loadingAccess ? "Loading Project access…" : description(project, owner)}</p>
                </div>
              </header>
            )}
            {showVisibilityEditor &&
              linkAccess &&
              !failed &&
              (() => {
                const chooseVisibility = (option: (typeof linkAccess.options)[number]) => {
                  if (!option.kind) {
                    save(
                      linkAccess.organization
                        ? { action: "set_organization_access", organization_id: null }
                        : { action: "set_domain_view", domain: null },
                    );
                    return;
                  }
                  const targetRole = linkAccess.role ?? "viewer";
                  save(
                    option.kind === "domain"
                      ? { action: "set_domain_view", domain: option.value, role: targetRole }
                      : {
                          action: "set_organization_access",
                          organization_id: option.id ?? null,
                          role: targetRole,
                        },
                  );
                };
                return (
                  <section className="project-visibility-editor" aria-label="Project visibility">
                    <div
                      className="project-visibility-options"
                      role="radiogroup"
                      aria-label="Project visibility"
                    >
                      {linkAccess.options.map((option) => {
                        const checked = linkAccess.selected === option.value;
                        const label = !option.kind
                          ? "Private"
                          : `Shared with ${option.name ?? option.value}`;
                        const detail = !option.kind
                          ? "Only you can see this project."
                          : option.kind === "organization"
                            ? `Members of ${option.name ?? option.value} can view and collaborate, depending on their permission level`
                            : `People with a verified ${option.name ?? option.value} email can view this project.`;
                        return (
                          <label
                            key={option.value || "private"}
                            className="project-visibility-option"
                            data-selected={checked ? "true" : undefined}
                            data-disabled={
                              option.disabled || state.name !== "ready" ? "true" : undefined
                            }
                          >
                            <input
                              type="radio"
                              name={`${dialogId}-visibility`}
                              value={option.value}
                              checked={checked}
                              disabled={state.name !== "ready" || option.disabled}
                              onChange={() => chooseVisibility(option)}
                            />
                            <span>
                              <strong>{label}</strong>
                              <span>{detail}</span>
                            </span>
                          </label>
                        );
                      })}
                    </div>
                    {linkAccess.expired ? (
                      <Notice
                        variant="card"
                        tone="warning"
                        role="note"
                        className="page-domain-sharing-note"
                      >
                        <p>
                          {linkAccess.expired.kind === "domain"
                            ? "Your company email verification expired. Sign in again with the same account to enable company sharing."
                            : `Your membership in ${linkAccess.expired.name} needs confirming. Sign in again with the same account to change this sharing.`}
                        </p>
                        {linkAccess.unverified && (
                          <p>
                            {linkAccess.organization
                              ? `Members of ${linkAccess.organization.name} can still open this Project.`
                              : `People at ${linkAccess.domain} can still open this Project.`}{" "}
                            {linkAccess.narrowOnly
                              ? "You can lower their role, or choose Private to stop sharing with them."
                              : "Choose Private to stop sharing with them."}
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
                            disabled={state.name !== "ready"}
                            onClick={() => dispatch({ type: "load" })}
                          >
                            Refresh sharing settings
                          </Button>
                        </div>
                      </Notice>
                    ) : (
                      linkAccess.unverified &&
                      (linkAccess.organization ? (
                        <Notice
                          variant="card"
                          tone="warning"
                          role="note"
                          className="page-domain-sharing-note"
                        >
                          <p>
                            You are not a member of {linkAccess.organization.name} now. Its members
                            can still open this Project. Choose Private to stop sharing with them;
                            sharing again needs membership in {linkAccess.organization.name}.
                          </p>
                        </Notice>
                      ) : (
                        <Notice
                          variant="card"
                          tone="warning"
                          role="note"
                          className="page-domain-sharing-note"
                        >
                          <p>
                            You are not signed in with a verified {linkAccess.domain} email. People
                            at {linkAccess.domain} can still open this Project. You can lower their
                            role, or choose Private to stop sharing with them; a higher role or
                            sharing again needs a verified {linkAccess.domain} email.
                          </p>
                        </Notice>
                      ))
                    )}
                  </section>
                );
              })()}
            {owner &&
              !failed &&
              state.value &&
              (hasAgentPolicy || Boolean(linkAccess?.role)) &&
              (() => {
                const isOrgLink = Boolean(linkAccess?.organization);
                const rawPeopleRole = isOrgLink
                  ? (state.value.peopleRole ?? linkAccess?.role ?? null)
                  : (linkAccess?.role ?? null);
                const currentRole: PeopleRole | null =
                  rawPeopleRole && isPeopleRole(rawPeopleRole) ? rawPeopleRole : null;
                const peopleOptions: readonly PeopleRole[] = isOrgLink
                  ? ["viewer", "commenter", "contractor", "editor"]
                  : ["viewer", "commenter", "editor"];
                const roleRank = ["viewer", "commenter", "editor"];
                const activePresetId =
                  state.value.agentPolicyPreset ??
                  agentPolicyToPreset(state.value.agentPolicy) ??
                  null;
                const domainRank = linkAccess?.role ? roleRank.indexOf(linkAccess.role) : -1;
                return (
                  <PermissionsSection
                    headingId={`${dialogId}-defaults`}
                    levelsId={`${dialogId}-agent-levels`}
                    heading="Default Permissions"
                    description={
                      isPrivate
                        ? "Control the default permissions for your agents in this project. Individual pages can override this setting as appropriate."
                        : "Control the default permissions in this project. Individual pages can override this setting as appropriate."
                    }
                    showLevels={showAgentLevels}
                    onToggleLevels={() => setShowAgentLevels((current) => !current)}
                    people={
                      currentRole && linkAccess
                        ? {
                            id: `${dialogId}-org-role`,
                            className: "page-organization-role",
                            value: currentRole,
                            effectiveRole: currentRole,
                            options: peopleOptions,
                            disabled:
                              state.name !== "ready" ||
                              (linkAccess.unverified && !linkAccess.narrowOnly),
                            isOptionDisabled: (optionRole) => {
                              const rank = roleRank.indexOf(optionRole);
                              return Boolean(
                                linkAccess.narrowOnly &&
                                rank !== -1 &&
                                domainRank !== -1 &&
                                rank > domainRank,
                              );
                            },
                            status: inlineStatus("people"),
                            onChange: (nextRole) => {
                              const active = linkAccess.options.find(
                                (candidate) => candidate.value === linkAccess.selected,
                              );
                              if (!active?.kind) return;
                              save(
                                active.kind === "domain"
                                  ? {
                                      action: "set_domain_view",
                                      domain: active.value,
                                      role: nextRole,
                                    }
                                  : {
                                      action: "set_organization_access",
                                      organization_id: active.id ?? null,
                                      role: nextRole,
                                    },
                              );
                            },
                          }
                        : null
                    }
                    agents={
                      hasAgentPolicy
                        ? {
                            id: "project-agent-policy",
                            ariaLabel: "Agents",
                            value: activePresetId ?? "",
                            effectivePresetId: activePresetId,
                            disabled: state.name !== "ready",
                            status: inlineStatus("agents"),
                            onChange: (next) => {
                              if (next)
                                save({
                                  action: "set_agent_policy",
                                  preset: next as AgentPolicyPresetId,
                                });
                            },
                          }
                        : null
                    }
                  />
                );
              })()}
            {owner && !failed && state.value && state.value.individualSharing !== false && (
              <div className="sharing-panel">
                <form
                  data-sharing-invite
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (email.trim() && event.currentTarget.checkValidity())
                      save({ action: "invite", email: email.trim(), role });
                  }}
                >
                  <div>
                    <label htmlFor={`${inviteId}-email`}>Invite by email</label>
                    <input
                      id={`${inviteId}-email`}
                      name="invite-email"
                      type="email"
                      value={email}
                      placeholder="name@example.com"
                      autoComplete="email"
                      onChange={(event) => setEmail(event.target.value)}
                    />
                  </div>
                  <div>
                    <label htmlFor={`${inviteId}-scope`}>Access</label>
                    <primitives.ScopeSelect
                      id={`${inviteId}-scope`}
                      value={role}
                      onValueChange={setRole}
                    />
                  </div>
                  <button type="submit" disabled={!inviteReady || busyAction === "invite"}>
                    <Mail size={16} aria-hidden="true" />
                    Invite
                  </button>
                </form>
              </div>
            )}
            {owner &&
              !failed &&
              state.value &&
              state.value.individualSharing !== false &&
              state.value.memberSearch &&
              organizations.length > 0 && (
                <MemberPicker
                  organizations={organizations}
                  preferred={state.value.organizationAccess?.id}
                  busy={state.name !== "ready"}
                  onGrant={pick}
                />
              )}
            {showCurrentAccess && (
              <div className="sharing-panel">
                <CurrentAccess
                  resourceLabel="Project"
                  accessProjection={{ accessRows: rows, accessSummary: null }}
                  busyAction={busyAction}
                  emptyAccessMessage={
                    failed ? "Members could not be loaded." : "Only you have access."
                  }
                  roleOptions={ROLE_OPTIONS}
                  showInitialAccessLoading={loadingAccess}
                  concealEmails
                  onRemoveAccessRow={(accessRow) =>
                    save(
                      accessRow.kind === "invite"
                        ? { action: "revoke_invite", invite_id: accessRow.id }
                        : { action: "set_role", principal: accessRow.principal, role: null },
                    )
                  }
                  onChangeAccessRowRole={
                    state.value?.individualSharing === false
                      ? undefined
                      : (accessRow, nextRole) =>
                          save({
                            action: "set_role",
                            principal: accessRow.principal,
                            role: nextRole,
                          })
                  }
                />
              </div>
            )}
            <SharingActions
              showConnectAgent={Boolean(session?.identity?.principal)}
              copyLabel="Copy Project link"
              copied={copied}
              onCopy={copyLink}
            />
          </div>
          {showBottomMessage && bottomMessage && (
            <p
              className="page-sharing-note"
              role={failed || saveError || copyStatus.startsWith("Could not") ? "alert" : "status"}
            >
              {bottomMessage}
            </p>
          )}
          {failed && (
            <button
              type="button"
              className="subtle-button page-sharing-retry"
              onClick={() => dispatch({ type: "load" })}
            >
              Reload members
            </button>
          )}
          {showIndividualNote && (
            <p className="page-sharing-note">
              {emailInvitationNote(state.value) ??
                "No email is sent. Share the Project link yourself; access stays pending until they open it signed in with that verified email."}{" "}
              Changes reach open Pages within 60 seconds.
            </p>
          )}
        </section>
      )}
    </div>
  );
}
