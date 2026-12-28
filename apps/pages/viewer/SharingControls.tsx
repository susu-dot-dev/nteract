import React, { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ArrowLeft, ChevronRight, FolderInput, Link2, Share2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { CurrentAccess } from "@nteract/sharing-panel";
import { AddPerson } from "./AddPerson.tsx";
import { request } from "./request.ts";
import { isResponseObject } from "./response-values.ts";
import {
  PAGE_AGENT_PRESET_DESCRIPTIONS,
  PAGE_PEOPLE_ROLES,
  PAGE_PEOPLE_ROLE_DESCRIPTIONS,
  PEOPLE_ROLE_LABELS,
  agentPolicyPreset,
  agentPolicyToPreset,
  agentRoleOverrideToPreset,
  isPagePeopleRole,
  isPeopleRole,
  type AgentPolicy,
  type AgentPolicyPresetId,
  type AgentRoleOverride,
  type PeopleRole,
} from "../shared/agent-policy.ts";
import { PermissionsSection, SaveIndicator, SharingActions } from "./SharingSections.tsx";

/** Grantable Page roles and their labels, weakest first. */
import { ROLE_LABELS } from "./sharing-roles.ts";
export { ROLE_LABELS } from "./sharing-roles.ts";
import "./sharing-panel.css";
import { createSharingAccess, sharingAvailable, SHARING_FRESH_MS } from "./sharing-access.ts";
import {
  directMemberLabel,
  duplicateDirectMemberNames,
  linkAccessProjection,
} from "./sharing-projection.ts";
import { LinkAccess } from "./LinkAccess.tsx";
import { copyLinkPath, projectLinkPath, readPageRoute } from "../shared/routes.ts";
import { sessionTitle } from "./address-slug.ts";

export type SharingAccessRow = import("@nteract/sharing-panel").SharingAccessRow;
export type PageSharingRow = SharingAccessRow & { principal?: string };
export type PageSharingMember = {
  principal: string;
  role: string;
  displayName?: string | null;
  email?: string | null;
  imageUrl?: string | null;
};
export type PageSharingInvite = {
  id: string;
  email: string;
  role: string;
};
export type PageSharingAccessValue = {
  access?: {
    canManageAccess?: boolean;
    revision?: number;
    source?: string;
    [key: string]: unknown;
  };
  owner?: { principal?: string; displayName?: string | null; imageUrl?: string | null };
  members?: readonly PageSharingMember[];
  invites?: readonly PageSharingInvite[];
  memberSearch?: boolean;
  emailInvitationsClaimable?: boolean;
  individualSharing?: boolean;
  standaloneSharing?: boolean;
  projectId?: string | null;
  projectOrganizationAccess?: { id: string; name: string; role: string } | null;
  projectPeopleRole?: PeopleRole | null;
  peopleRoleOverride?: PeopleRole | null;
  canManageProject?: boolean;
  agentPolicy?: AgentPolicy | null;
  agentPolicyPreset?: AgentPolicyPresetId | null;
  agentDefaultRole?: "viewer" | "commenter" | "editor" | null;
  agentRoleOverride?: AgentRoleOverride | null;
  organizationOptions?: { id: string; name: string }[];
  organizationProof?: Record<string, unknown> | null;
  organizationAccess?: { id: string; name: string; role: string } | null;
  organizationAccessOwnerVerified?: boolean;
  domainOptions?: readonly unknown[];
  domainProof?: Record<string, unknown> | null;
  domainView?: { domain?: unknown; role?: unknown } | null;
  domainViewOwnerVerified?: boolean;
  [key: string]: unknown;
};
export type SharingControlsSession = import("./sharing-access.ts").SharingSessionLike & {
  identity?: { principal?: string; displayName?: string | null; email?: string | null } | null;
  access?:
    | {
        canRead?: boolean;
        role?: string;
        source?: string;
        revision?: number;
        generation?: unknown;
      }
    | null
    | undefined;
  doc?: { title?: unknown } | null;
  hidden?: boolean;
  subscribe?: (listener: () => void) => () => void;
  snapshot?: () => { title?: string } | null | undefined;
};
export type SharingControlsProps = {
  session: SharingControlsSession;
  inheritedProject?: string | null;
  trigger?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onMoveToProject?: () => void;
  returnFocus?: import("react").RefObject<HTMLElement | null> | null;
  panelRef?: import("react").RefObject<HTMLElement | null> | null;
  triggerRef?: import("react").RefObject<HTMLButtonElement | null> | null;
};

const ROLE_MAP: Record<string, string> = ROLE_LABELS;
const ROLE_OPTIONS = Object.entries(ROLE_LABELS).map(([value, label]) => ({ value, label }));

const roleLabel = (role: string): string => ROLE_MAP[role] ?? ROLE_LABELS.viewer;

function accessRows(value: PageSharingAccessValue): PageSharingRow[] {
  const rows: PageSharingRow[] = [];
  const members = value?.members ?? [];
  const duplicateNames = duplicateDirectMemberNames([
    ...(value?.owner ? [value.owner] : []),
    ...members,
  ]);

  const row = (
    item: Partial<PageSharingRow> & {
      id: string;
      kind: PageSharingRow["kind"];
      label: string;
      badge: string;
      removable: boolean;
    },
  ): PageSharingRow => ({
    detail: "",
    title: item.label,
    stateLabel: null,
    stateTone: null,
    ...item,
  });
  if (value?.owner)
    rows.push(
      row({
        id: "owner",
        kind: "acl",
        imageUrl: value.owner.imageUrl ?? null,
        label: value.owner.displayName || "Owner",
        badge: "Owner",
        removable: false,
      }),
    );
  for (const member of members)
    rows.push(
      row({
        id: member.principal,
        kind: "acl",
        imageUrl: member.imageUrl ?? null,
        principal: member.principal,
        ...directMemberLabel(member.principal, member, { duplicateNames }),
        badge: roleLabel(member.role),
        role: Object.hasOwn(ROLE_LABELS, member.role) ? member.role : undefined,
        removable: true,
      }),
    );
  for (const invite of value?.invites ?? [])
    rows.push(
      row({
        id: invite.id,
        kind: "invite",
        label: invite.email,
        badge: roleLabel(invite.role),
        stateLabel: "Pending",
        stateTone: "pending",
        removable: true,
      }),
    );
  return rows;
}

const roleNames = new Map([
  ["viewer", "Viewer"],
  ["editor", "Editor"],
  ["commenter", "Commenter"],
  ["owner", "Owner"],
]);

// A live OAuth grant is a hint about setup only. An empty or missing list
// says nothing about other credentials or access in a particular chat.
function agentHint(body: unknown) {
  if (!isResponseObject(body) || !Array.isArray(body.agents)) return "guide";
  const agents = body.agents.filter(
    (agent) => isResponseObject(agent) && typeof agent.id === "string",
  );
  if (agents.some((agent) => agent.reconnect_recommended === true)) return "reconnect";
  return agents.length ? "connected" : "guide";
}

function useAgentHint(open: boolean) {
  const [hint, setHint] = useState<ReturnType<typeof agentHint>>("guide");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void request("/api/auth/grants", { signal: controller.signal }).then(
      (body) => {
        if (!controller.signal.aborted) setHint(agentHint(body));
      },
      () => {
        if (!controller.signal.aborted) setHint("guide");
      },
    );
    return () => controller.abort();
  }, [open]);
  return hint;
}

function AgentHint({ hint }: { hint: ReturnType<typeof agentHint> }) {
  const label =
    hint === "connected"
      ? "Check agent setup"
      : hint === "reconnect"
        ? "Reconnect an agent"
        : "Connect an agent";
  const guide = (
    <a href="/connect" target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
  return (
    <div className="share-agent">
      {/* Keep the robot in the editor chunk, off the home route. */}
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="8" width="16" height="12" rx="3" />
        <path d="M12 8V4H9 M2 14h2 M20 14h2 M9 13v2 M15 13v2" />
      </svg>
      <div>
        Use Copy link to open this Page with your agent.
        <p>
          {hint === "connected" ? (
            <>Can’t open it? {guide}</>
          ) : hint === "reconnect" ? (
            <>New sign-in available. {guide}</>
          ) : (
            <>Need to set one up? {guide}.</>
          )}
        </p>
      </div>
    </div>
  );
}

type ShareView = "share" | "access";

/**
 * Share for one Page. By default it renders its own Share button and owns its
 * open state; a caller can own it instead with `open` and `onOpenChange`.
 * With `trigger={false}` another control opens it: there is no Share button,
 * the panel takes focus when it opens, and Escape returns focus to
 * `returnFocus`. `trigger` can change while the panel is open (the phone
 * header and the desktop header share one instance); the draft, any message
 * and the focused field stay as they are. `panelRef` receives the open panel,
 * the element that takes focus, so the caller can move focus into it;
 * `triggerRef` receives the Share button while there is one.
 */
export function SharingControls({ session, ...options }: SharingControlsProps) {
  return (
    <PageSharing
      key={`${session.identity?.principal}:${session.pageId}`}
      session={session}
      {...options}
    />
  );
}

function PageSharing({
  session,
  inheritedProject,
  trigger = true,
  open: requested,
  onOpenChange,
  onMoveToProject,
  returnFocus,
  panelRef,
  triggerRef,
}: SharingControlsProps) {
  const [own, setOwn] = useState(false),
    [view, setView] = useState<ShareView>("share"),
    [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "failed">("idle"),
    [message, setMessage] = useState(""),
    [showAgentLevels, setShowAgentLevels] = useState(false),
    [savedTarget, setSavedTarget] = useState<"people" | "agents" | null>(null);
  const dialogId = useId();
  const cache = useMemo(() => createSharingAccess(session), [session]);
  const state = useSyncExternalStore(cache.subscribe, cache.getSnapshot);
  const available = sharingAvailable(session);
  const owner = available && !!session.canManageAccess;
  const value = owner ? (state.value as PageSharingAccessValue | null) : null;
  const stateError =
    state.error !== null && typeof state.error === "object"
      ? (state.error as { message?: string; status?: number })
      : null;
  const busy = state.busy;
  const loading = owner && !value && !state.error;
  const controlled = requested !== undefined;
  const open = controlled ? requested : own;
  const hint = useAgentHint(open && available);

  const setOpen: (next: boolean) => void = controlled
    ? (next) => onOpenChange?.(next)
    : (next) => setOwn(next);
  const changeOpen = useRef(setOpen);
  changeOpen.current = setOpen;
  const detached = useRef(!trigger);
  detached.current = !trigger;
  // Where Escape sends focus, read when the key arrives.

  const escapeTarget: import("react").RefObject<() => HTMLElement | null | undefined> = useRef(
    () => (trigger ? button : returnFocus)?.current,
  );
  escapeTarget.current = () => (trigger ? button : returnFocus)?.current;

  const root: import("react").RefObject<HTMLDivElement | null> = useRef(null);

  const button: import("react").RefObject<HTMLButtonElement | null> = useRef(null);

  const dialog: import("react").RefObject<HTMLDivElement | null> = useRef(null);
  const epoch = useRef(0),
    proofExpired = useRef(false);
  useEffect(() => {
    cache.activate();
    return () => cache.dispose();
  }, [cache]);
  // Start before Share is opened. Re-check when session authority changes, but
  // not on ordinary document edits or popover close/reopen.
  useEffect(() => {
    cache.invalidate();
    if (owner) void cache.read().catch(() => {});
  }, [cache, owner, session.access?.revision, session.access?.generation]);
  useEffect(() => {
    if (!open || !owner) return;
    // While company proof is expired, returning from the sign-in tab must
    // bypass the freshness window to pick up the renewed proof.
    const refresh = () => {
      if (document.visibilityState !== "hidden")
        void cache.read({ force: proofExpired.current }).catch(() => {});
    };
    refresh();
    const timer = setInterval(refresh, SHARING_FRESH_MS);

    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [open, owner, cache]);
  useEffect(() => {
    if (!open) return;
    ++epoch.current;
    setCopyStatus("idle");
    setMessage("");
    setSavedTarget(null);
    setShowAgentLevels(false);
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!root.current?.contains(target)) changeOpen.current(false);
    };

    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        changeOpen.current(false);
        escapeTarget.current()?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      epoch.current++;
      origin.current = null;
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open, cache]);
  // Opened from another control, the panel takes focus so its contents come
  // next. Only opening moves focus; a layout switch while open leaves it.
  useEffect(() => {
    if (open && detached.current) dialog.current?.focus({ preventScroll: true });
  }, [open]);

  async function mutate(action: Record<string, unknown>, key: string) {
    if (busy || !manage) return false;
    const revision = epoch.current;
    setMessage("");
    if (key === "people" || key === "agents") setSavedTarget(null);
    try {
      const result = await cache.mutate(action, key);
      if (!result || revision !== epoch.current) return false;
      // The change was applied but the list wasn't read again: show that error alone.
      if (cache.getSnapshot().error) return true;
      if (key === "people" || key === "agents") {
        setSavedTarget(key);
        return true;
      }
      // An email can update an existing member immediately.
      const invites = cache.getSnapshot().value?.invites;
      if (
        key === "invite" &&
        Array.isArray(invites) &&
        invites.some((invite) => invite.email === action.email)
      ) {
        setMessage("Pending. Send them the link to open with their verified email within 7 days.");
      } else if (key === "pick" || key === "invite") {
        setMessage("Access updated. Copy the link to share it.");
      } else if (action.action === "set_role") {
        setMessage("Access updated.");
      }
      return true;
    } catch {
      // The resource retains the error and invalidates/reloads stale access.
      return false;
    }
  }
  async function copyLink() {
    if (copyStatus === "copying") return;
    setCopyStatus("copying");
    const revision = epoch.current;
    try {
      // The same link the document menu's Copy link gives (copyLinkPath):
      // a Project's content copies its Project, and a Page carries its
      // title's slug.
      const shown = readPageRoute(location.href);
      const id = shown.kind === "project" ? shown.projectId : session.pageId;
      const titleSession = session as import("./address-slug.ts").TitleSessionLike;
      await navigator.clipboard.writeText(
        location.origin + copyLinkPath(id, location.href, sessionTitle(titleSession)),
      );
      if (revision === epoch.current) setCopyStatus("copied");
    } catch {
      if (revision === epoch.current) setCopyStatus("failed");
    }
  }
  const manage = owner && !!value?.access?.canManageAccess;
  const showInvite =
    manage ||
    (!value &&
      owner &&
      session.access?.role === "owner" &&
      ![401, 403, 404].includes(stateError?.status ?? -1));
  const linkAccess = manage ? linkAccessProjection(value) : null;
  proofExpired.current = !!linkAccess?.expired;
  const audience = linkAccess?.organization?.name ?? linkAccess?.domain;
  const pending = value?.invites?.length ?? 0;
  const standaloneLocked = manage && value?.standaloneSharing === false && !inheritedProject;
  const hasManageableAccess = Boolean(linkAccess || value?.members?.length || pending > 0);
  const showManageAccess = manage && hasManageableAccess;
  const simplifiedView =
    manage &&
    value !== null &&
    !hasManageableAccess &&
    (value.individualSharing === false || value.standaloneSharing === false);
  const rawProjectPeopleRole =
    value?.projectPeopleRole ?? value?.projectOrganizationAccess?.role ?? null;
  const projectPeopleRole: PeopleRole | null =
    rawProjectPeopleRole && isPeopleRole(rawProjectPeopleRole) ? rawProjectPeopleRole : null;
  const peopleOverride: PeopleRole | null =
    value?.peopleRoleOverride && isPeopleRole(value.peopleRoleOverride)
      ? value.peopleRoleOverride
      : null;
  const effectivePeopleRole: PeopleRole | null = peopleOverride ?? projectPeopleRole;
  const hasProjectPolicy = Boolean(
    value?.agentPolicy || value?.agentPolicyPreset || value?.agentDefaultRole,
  );
  const projectAgentPresetId: AgentPolicyPresetId | null =
    value?.agentPolicyPreset ??
    agentPolicyToPreset(value?.agentPolicy) ??
    (value?.agentDefaultRole ? agentRoleOverrideToPreset(value.agentDefaultRole) : null);
  const agentOverridePresetId: AgentPolicyPresetId | null = agentRoleOverrideToPreset(
    value?.agentRoleOverride,
  );
  const effectiveAgentPresetId: AgentPolicyPresetId | null =
    agentOverridePresetId ?? projectAgentPresetId;
  const inlineStatus = (target: "people" | "agents") => {
    if (busy === target) return <SaveIndicator state="saving" />;
    if (!busy && !state.error && savedTarget === target) return <SaveIndicator state="saved" />;
    return null;
  };
  const projectHref = value?.projectId
    ? projectLinkPath({ project_id: value.projectId, title: inheritedProject })
    : null;
  const showPeopleField = Boolean(
    value && (value.projectOrganizationAccess || value.peopleRoleOverride),
  );
  const isProjectPage = Boolean(inheritedProject && value?.projectId);
  const projectPeopleLabel = projectPeopleRole ? PEOPLE_ROLE_LABELS[projectPeopleRole] : null;
  const projectAgentLabel = projectAgentPresetId
    ? (agentPolicyPreset(projectAgentPresetId)?.label ?? "Custom")
    : hasProjectPolicy
      ? "Custom"
      : null;
  const permissionsSection =
    manage && value ? (
      <PermissionsSection
        headingId={`${dialogId}-permissions`}
        levelsId={`${dialogId}-agent-levels`}
        heading="Permissions"
        description={
          isProjectPage
            ? "Changes here apply to this page only."
            : "Control agent permissions for this page."
        }
        showLevels={showAgentLevels}
        onToggleLevels={() => setShowAgentLevels((current) => !current)}
        people={
          showPeopleField
            ? {
                id: "page-people-role",
                ariaLabel: "People role on this Page",
                value: peopleOverride && isPagePeopleRole(peopleOverride) ? peopleOverride : "",
                effectiveRole: effectivePeopleRole,
                options: PAGE_PEOPLE_ROLES,
                defaultOptionLabel: projectPeopleLabel
                  ? `Project default (${projectPeopleLabel})`
                  : "Project default",
                formatOptionLabel: (optionRole, baseLabel) =>
                  optionRole === projectPeopleRole ? `${baseLabel} (override)` : baseLabel,
                sourceLabel: peopleOverride ? "Page override" : "From project",
                disabled: Boolean(busy),
                status: inlineStatus("people"),
                description: effectivePeopleRole
                  ? isPagePeopleRole(effectivePeopleRole)
                    ? PAGE_PEOPLE_ROLE_DESCRIPTIONS[effectivePeopleRole]
                    : PAGE_PEOPLE_ROLE_DESCRIPTIONS.commenter
                  : null,
                onChange: (next) =>
                  void mutate(
                    { action: "set_people_role_override", role: next === "" ? null : next },
                    "people",
                  ),
              }
            : null
        }
        agents={{
          id: "page-agent-role",
          ariaLabel: "Agents role on this Page",
          value: agentOverridePresetId ?? "",
          effectivePresetId: effectiveAgentPresetId,
          defaultOptionLabel: isProjectPage
            ? projectAgentLabel
              ? `Project default (${projectAgentLabel})`
              : "Project default"
            : "No limit (default)",
          formatOptionLabel: isProjectPage
            ? (presetId, baseLabel) =>
                presetId === projectAgentPresetId ? `${baseLabel} (override)` : baseLabel
            : undefined,
          sourceLabel: isProjectPage
            ? value.agentRoleOverride
              ? "Page override"
              : "From project"
            : null,
          disabled: Boolean(busy),
          status: inlineStatus("agents"),
          description: effectiveAgentPresetId
            ? PAGE_AGENT_PRESET_DESCRIPTIONS[effectiveAgentPresetId]
            : !hasProjectPolicy
              ? "Your agents can read, comment, and edit this page."
              : null,
          onChange: (next) =>
            void mutate(
              { action: "set_agent_role_override", role: next === "" ? null : next },
              "agents",
            ),
        }}
        legendNote={
          isProjectPage
            ? "On an individual Page, People overrides apply to other Project members; Create is set by the Project."
            : undefined
        }
      />
    ) : null;
  const summary = [
    audience && linkAccess?.role ? `${audience} · ${roleLabel(linkAccess.role)}` : null,
    inheritedProject ? `Project: ${inheritedProject}` : null,
    value?.members?.length ? `${value.members.length} direct` : null,
    pending ? `${pending} pending` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const origin = useRef<HTMLButtonElement>(null);
  const active = manage ? view : "share";
  useEffect(() => {
    if (!open || !manage) setView("share");
  }, [open, manage]);
  useEffect(() => {
    if (!open) return;
    if (active !== "share")
      dialog.current?.querySelector<HTMLButtonElement>('[aria-label="Back to sharing"]')?.focus();
    else if (origin.current) {
      if (!origin.current.isConnected)
        dialog.current?.querySelector<HTMLButtonElement>(".share-primary")?.focus();
      else origin.current.focus();
      origin.current = null;
    }
  }, [active, open]);
  const feedback = owner && (
    <>
      {stateError?.message ? (
        <p className="page-sharing-note" role="alert">
          {stateError.message}
        </p>
      ) : (
        message && (
          <p className="page-sharing-note" role="status">
            {message}
          </p>
        )
      )}
      {!!state.error && (
        <button
          className="subtle-button page-sharing-retry"
          disabled={state.refreshing || !!busy}
          onClick={() => void cache.read({ force: true }).catch(() => {})}
        >
          Retry sharing settings
        </button>
      )}
    </>
  );
  function navigate(next: ShareView, button?: HTMLButtonElement) {
    if (button) origin.current = button;
    if (copyStatus !== "copying") setCopyStatus("idle");
    setMessage("");
    setView(next);
    if (dialog.current) dialog.current.scrollTop = 0;
  }
  return (
    <div className="page-sharing" ref={root}>
      {trigger && (
        <button
          ref={(node) => {
            button.current = node;
            if (triggerRef) triggerRef.current = node;
          }}
          className="subtle-button"
          aria-expanded={open}
          aria-haspopup="dialog"
          onClick={() => changeOpen.current(!open)}
        >
          <Share2 size={17} aria-hidden="true" />
          <span>Share</span>
        </button>
      )}
      {open && (
        <div
          ref={(node) => {
            dialog.current = node;
            if (panelRef) panelRef.current = node;
          }}
          className={
            simplifiedView ? "page-sharing-popover project-sharing-panel" : "page-sharing-popover"
          }
          role="dialog"
          aria-label="Share Page"
          tabIndex={trigger ? undefined : -1}
        >
          <div hidden={active !== "share"} className="share-overview">
            {simplifiedView && value ? (
              <>
                <header className="project-visibility">
                  <p>
                    {isProjectPage ? (
                      value.projectOrganizationAccess ? (
                        <>
                          This project is shared with{" "}
                          <strong>{value.projectOrganizationAccess.name}</strong>.
                        </>
                      ) : (
                        <>
                          This project is <strong>private</strong>.
                        </>
                      )
                    ) : (
                      <>
                        This page is <strong>private</strong>.
                      </>
                    )}
                    {isProjectPage && projectHref && (
                      <a className="project-visibility-change" href={projectHref}>
                        Go to project
                      </a>
                    )}
                  </p>
                  {standaloneLocked && (
                    <p className="project-visibility-detail">
                      Standalone Pages can’t be shared with other people. Move this Page into a
                      Project to share it with your organization.
                    </p>
                  )}
                  {standaloneLocked && onMoveToProject && (
                    <div className="project-visibility-action">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setOpen(false);
                          onMoveToProject();
                        }}
                      >
                        <FolderInput size={16} aria-hidden="true" />
                        Move to a Project…
                      </Button>
                    </div>
                  )}
                </header>
                {permissionsSection}
                <SharingActions
                  showConnectAgent={Boolean(session.identity?.principal)}
                  copyLabel="Copy Page link"
                  copied={copyStatus === "copied"}
                  onCopy={copyLink}
                />
                {copyStatus === "failed" && (
                  <p className="page-sharing-note" role="alert">
                    Could not copy the link. Try again.
                  </p>
                )}
              </>
            ) : (
              <>
                <header className="share-heading">
                  <div>
                    <h2>Share Page</h2> <span>{roleNames.get(session.access?.role ?? "")}</span>
                    <p>
                      {available && !owner
                        ? "Only the Page creator can change sharing."
                        : standaloneLocked
                          ? "Only you can open this Page."
                          : inheritedProject &&
                              value?.projectOrganizationAccess &&
                              effectivePeopleRole
                            ? `${value.projectOrganizationAccess.name} · ${PEOPLE_ROLE_LABELS[effectivePeopleRole]} (via ${inheritedProject}).`
                            : inheritedProject && value && !value.projectOrganizationAccess
                              ? `Private in ${inheritedProject}. Copying doesn’t grant access.`
                              : "Copying doesn’t grant access."}
                    </p>
                    {copyStatus === "failed" && (
                      <p role="alert">Could not copy the link. Try again.</p>
                    )}
                    {copyStatus === "copied" && <p role="status">Link copied.</p>}
                  </div>
                  <button
                    type="button"
                    className="share-primary"
                    aria-label="Copy link"
                    onClick={copyLink}
                  >
                    <Link2 size={16} aria-hidden="true" />
                    Copy link
                  </button>
                </header>
                {available && <AgentHint hint={hint} />}
                {showInvite && value?.individualSharing !== false && (
                  <AddPerson
                    organizations={
                      manage && value?.memberSearch ? (value.organizationOptions ?? []) : []
                    }
                    preferred={value?.organizationAccess?.id}
                    emailAllowed={value?.emailInvitationsClaimable !== false}
                    busy={busy}
                    hasLinkAccess={!!linkAccess}
                    ready={manage}
                    onAdd={(change) =>
                      mutate(change, change.action === "invite" ? "invite" : "pick")
                    }
                  />
                )}
                {standaloneLocked && (
                  <section className="share-role-section" aria-label="Standalone Page sharing">
                    <p>
                      Standalone Pages can’t be shared with other people. Move this Page into a
                      Project to share it with your organization.
                    </p>
                    {onMoveToProject && (
                      <div>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setOpen(false);
                            onMoveToProject();
                          }}
                        >
                          <FolderInput size={16} aria-hidden="true" />
                          Move to a Project…
                        </Button>
                      </div>
                    )}
                  </section>
                )}
                {permissionsSection}
              </>
            )}
            {active === "share" && feedback}
            {loading && (
              <p className="page-sharing-note" role="status">
                Loading sharing settings…
              </p>
            )}
            {showManageAccess && (
              <button
                type="button"
                className="page-preview-entry share-access-entry"
                onClick={(event) => navigate("access", event.currentTarget)}
              >
                <Users size={18} aria-hidden="true" />
                <span>
                  <strong>Manage access</strong>
                  <span>{summary || "Only you"}</span>
                  {linkAccess?.unverified && (
                    <span className="share-warning">Check link access</span>
                  )}
                </span>
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            )}
          </div>
          {available && !session.canManageAccess && inheritedProject && (
            <p className="page-sharing-note">
              People with access to {inheritedProject} can open this Page.
            </p>
          )}
          {active === "access" && value && (
            <>
              <header className="share-heading">
                <button
                  type="button"
                  className="subtle-button"
                  aria-label="Back to sharing"
                  onClick={() => navigate("share")}
                >
                  <ArrowLeft size={18} aria-hidden="true" />
                </button>
                <h2>Manage access</h2>
              </header>
              {linkAccess && (
                <LinkAccess
                  linkAccess={linkAccess}
                  resource="Page"
                  busy={!!busy}
                  refreshing={!!state.refreshing}
                  onChange={(change) => void mutate(change, "domain-view")}
                  onRefresh={() => void cache.read({ force: true }).catch(() => {})}
                />
              )}
              <div className="sharing-panel">
                <CurrentAccess
                  resourceLabel="Page"
                  accessProjection={{ accessRows: accessRows(value), accessSummary: null }}
                  busyAction={busy}
                  emptyAccessMessage="No direct collaborators are listed."
                  roleOptions={ROLE_OPTIONS}
                  concealEmails
                  onRemoveAccessRow={(row) =>
                    void mutate(
                      row.kind === "invite"
                        ? { action: "revoke_invite", invite_id: row.id }
                        : { action: "set_role", principal: row.principal, role: null },
                      row.id,
                    )
                  }
                  onChangeAccessRowRole={
                    value?.individualSharing === false
                      ? undefined
                      : (row, role) =>
                          void mutate(
                            { action: "set_role", principal: row.principal, role },
                            row.id,
                          )
                  }
                />
              </div>
              {inheritedProject && (
                <p className="page-sharing-note">
                  Members of{" "}
                  {projectHref ? <a href={projectHref}>{inheritedProject}</a> : inheritedProject}{" "}
                  also have access. Manage Project visibility in the Project.
                </p>
              )}
            </>
          )}
          {active === "access" && feedback}
        </div>
      )}
    </div>
  );
}
