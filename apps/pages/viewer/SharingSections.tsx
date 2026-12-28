import type { ReactNode } from "react";
import { Check, ChevronDown, Link2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  AGENT_POLICY_PRESETS,
  PEOPLE_ROLE_DESCRIPTIONS,
  PEOPLE_ROLE_LABELS,
  agentPolicyPreset,
  peopleRoleToPresetId,
  type AgentPolicyPresetId,
  type PeopleRole,
} from "../shared/agent-policy.ts";

export type InlineSaveState = "saving" | "saved" | null;

export function SaveIndicator({ state }: { state: InlineSaveState }) {
  if (!state) return null;
  if (state === "saving") {
    return (
      <span className="project-save-indicator" data-save-state="saving" role="status">
        <Loader2 className="project-save-spinner" size={14} aria-hidden="true" />
        <span className="sr-only">Saving…</span>
      </span>
    );
  }
  return (
    <span className="project-save-indicator" data-save-state="saved" role="status">
      <Check className="project-save-check" size={14} aria-hidden="true" />
      <span className="sr-only">Saved</span>
    </span>
  );
}

export function SharingActions({
  showConnectAgent,
  copyLabel,
  copied,
  onCopy,
}: {
  showConnectAgent: boolean;
  copyLabel: string;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
    <div className="project-actions">
      {showConnectAgent && (
        <Button type="button" variant="outline" size="sm" asChild>
          <a href="/connect" target="_blank" rel="noopener noreferrer">
            Connect Agent
          </a>
        </Button>
      )}
      <Button type="button" variant="default" size="sm" aria-label={copyLabel} onClick={onCopy}>
        {copied ? <Check aria-hidden="true" /> : <Link2 aria-hidden="true" />}
        {copied ? "Copied" : copyLabel}
      </Button>
    </div>
  );
}

export function PermissionLevelsTable({
  id,
  showPeople,
  peoplePresetId,
  agentsPresetId,
  legendNote,
}: {
  id: string;
  showPeople: boolean;
  peoplePresetId: AgentPolicyPresetId | null;
  agentsPresetId: AgentPolicyPresetId | null;
  legendNote?: string;
}) {
  return (
    <div id={id} className="project-levels-wrap">
      <table
        className="project-levels-table"
        aria-label={
          showPeople ? "Permission levels for people and agents" : "Agent permission levels"
        }
      >
        <thead>
          <tr>
            <th scope="col" rowSpan={2}>
              Level
            </th>
            <th scope="col" rowSpan={2} className="is-center">
              Comment
            </th>
            <th scope="col" rowSpan={2} className="is-center">
              Create
            </th>
            <th scope="colgroup" colSpan={3} className="is-group">
              Can edit
            </th>
          </tr>
          <tr>
            <th scope="col" className="is-center">
              Theirs
            </th>
            <th scope="col" className="is-center">
              Yours
            </th>
            <th scope="col" className="is-center">
              Anyone’s
            </th>
          </tr>
        </thead>
        <tbody>
          {AGENT_POLICY_PRESETS.map((preset) => {
            const peopleHere = showPeople && peoplePresetId === preset.id;
            const agentsHere = agentsPresetId === preset.id;
            const agentOnly = showPeople && preset.id === "user_pages";
            return (
              <tr
                key={preset.id}
                data-people-selected={peopleHere ? "true" : undefined}
                data-agents-selected={agentsHere ? "true" : undefined}
                data-selected={peopleHere || agentsHere ? "true" : undefined}
              >
                <th scope="row">
                  <span className="project-level-name">
                    <span>
                      {preset.label}
                      {agentOnly ? "*" : ""}
                    </span>
                    {peopleHere && (
                      <span
                        className="project-role-swatch is-people"
                        title="People"
                        aria-label="Selected for People"
                      />
                    )}
                    {agentsHere && (
                      <span
                        className="project-role-swatch is-agents"
                        title="Agents"
                        aria-label="Selected for Agents"
                      />
                    )}
                  </span>
                </th>
                <td className="is-center">
                  {preset.policy.other_user === "commenter" || preset.policy.other_user === "editor"
                    ? "✓"
                    : "—"}
                </td>
                <td className="is-center">{preset.policy.create ? "✓" : "—"}</td>
                <td className="is-center">{preset.policy.self === "editor" ? "✓" : "—"}</td>
                <td className="is-center">{preset.policy.own_user === "editor" ? "✓" : "—"}</td>
                <td className="is-center">{preset.policy.other_user === "editor" ? "✓" : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="project-defaults-desc">
        All levels can read Pages.
        {showPeople ? " *Co-author applies to agents only." : ""}
        {legendNote ? ` ${legendNote}` : ""}
      </p>
    </div>
  );
}

export type PeopleFieldConfig = {
  id: string;
  label?: string;
  ariaLabel?: string;
  className?: string;
  value: string;
  effectiveRole: PeopleRole | null;
  options: readonly PeopleRole[];
  defaultOptionLabel?: string;
  disabled?: boolean;
  isOptionDisabled?: (role: PeopleRole) => boolean;
  status?: ReactNode;
  sourceLabel?: string | null;
  formatOptionLabel?: (role: PeopleRole, label: string) => string;
  showReset?: boolean;
  onReset?: () => void;
  resetDisabled?: boolean;
  description?: string | null;
  onChange: (value: string) => void;
};

export type AgentsFieldConfig = {
  id: string;
  label?: string;
  ariaLabel?: string;
  value: string;
  effectivePresetId: AgentPolicyPresetId | null;
  defaultOptionLabel?: string;
  disabled?: boolean;
  status?: ReactNode;
  sourceLabel?: string | null;
  formatOptionLabel?: (presetId: AgentPolicyPresetId, label: string) => string;
  showReset?: boolean;
  onReset?: () => void;
  resetDisabled?: boolean;
  description?: string | null;
  onChange: (value: string) => void;
};

export function PermissionsSection({
  headingId,
  levelsId,
  heading = "Default Permissions",
  description,
  showLevels,
  onToggleLevels,
  people,
  agents,
  legendNote,
}: {
  headingId: string;
  levelsId: string;
  heading?: string;
  description: string;
  showLevels: boolean;
  onToggleLevels: () => void;
  people?: PeopleFieldConfig | null;
  agents?: AgentsFieldConfig | null;
  legendNote?: string;
}) {
  const peoplePresetId = people ? peopleRoleToPresetId(people.effectiveRole) : null;
  const activeAgentPreset = agents ? agentPolicyPreset(agents.effectivePresetId) : null;
  const peopleDescription =
    people?.description !== undefined
      ? people.description
      : people?.effectiveRole
        ? PEOPLE_ROLE_DESCRIPTIONS[people.effectiveRole]
        : null;
  const agentsDescription =
    agents?.description !== undefined
      ? agents.description
      : (activeAgentPreset?.description ?? null);

  return (
    <section className="project-defaults" aria-labelledby={headingId}>
      <div className="project-defaults-head">
        <div className="project-defaults-label-row">
          <h3 id={headingId}>{heading}</h3>
          {agents && (
            <button
              type="button"
              className="project-visibility-change project-levels-toggle"
              aria-expanded={showLevels}
              aria-controls={levelsId}
              onClick={onToggleLevels}
            >
              {showLevels ? "Hide levels" : "Compare levels"}
            </button>
          )}
        </div>
        <p>{description}</p>
      </div>
      {people && (
        <div className="project-defaults-field">
          <div className="project-defaults-label-row">
            <label htmlFor={people.id} className="project-role-label">
              <span className="project-role-swatch is-people" aria-hidden="true" />
              {people.label ?? "People"}
            </label>
            {(people.sourceLabel || people.showReset || people.status) && (
              <span className="project-defaults-label-meta">
                {people.sourceLabel && (
                  <span className="page-permission-source">{people.sourceLabel}</span>
                )}
                {people.showReset && people.onReset && (
                  <button
                    type="button"
                    className="project-visibility-change project-levels-toggle"
                    disabled={people.resetDisabled}
                    onClick={people.onReset}
                  >
                    Reset
                  </button>
                )}
                {people.status}
              </span>
            )}
          </div>
          <div className="relative">
            <select
              id={people.id}
              aria-label={people.ariaLabel}
              className={people.className}
              value={people.value}
              disabled={people.disabled}
              onChange={(event) => people.onChange(event.target.value)}
            >
              {people.defaultOptionLabel && <option value="">{people.defaultOptionLabel}</option>}
              {people.options.map((optionRole) => {
                const baseLabel = PEOPLE_ROLE_LABELS[optionRole];
                return (
                  <option
                    key={optionRole}
                    value={optionRole}
                    disabled={people.isOptionDisabled?.(optionRole)}
                  >
                    {people.formatOptionLabel
                      ? people.formatOptionLabel(optionRole, baseLabel)
                      : baseLabel}
                  </option>
                );
              })}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
          {peopleDescription && <p className="project-defaults-desc">{peopleDescription}</p>}
        </div>
      )}
      {agents && (
        <div className="project-defaults-field">
          <div className="project-defaults-label-row">
            <label htmlFor={agents.id} className="project-role-label">
              <span className="project-role-swatch is-agents" aria-hidden="true" />
              {agents.label ?? "Agents"}
            </label>
            {(agents.sourceLabel || agents.showReset || agents.status) && (
              <span className="project-defaults-label-meta">
                {agents.sourceLabel && (
                  <span className="page-permission-source">{agents.sourceLabel}</span>
                )}
                {agents.showReset && agents.onReset && (
                  <button
                    type="button"
                    className="project-visibility-change project-levels-toggle"
                    disabled={agents.resetDisabled}
                    onClick={agents.onReset}
                  >
                    Reset
                  </button>
                )}
                {agents.status}
              </span>
            )}
          </div>
          <div className="relative">
            <select
              id={agents.id}
              aria-label={agents.ariaLabel ?? "Agents"}
              value={agents.value}
              disabled={agents.disabled}
              onChange={(event) => agents.onChange(event.target.value)}
            >
              {agents.defaultOptionLabel ? (
                <option value="">{agents.defaultOptionLabel}</option>
              ) : (
                !agents.effectivePresetId && (
                  <option value="" disabled>
                    Custom
                  </option>
                )
              )}
              {AGENT_POLICY_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {agents.formatOptionLabel
                    ? agents.formatOptionLabel(preset.id, preset.label)
                    : preset.label}
                </option>
              ))}
            </select>
            <ChevronDown
              className="pointer-events-none absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
          </div>
          {agentsDescription && <p className="project-defaults-desc">{agentsDescription}</p>}
        </div>
      )}
      {agents && showLevels && (
        <PermissionLevelsTable
          id={levelsId}
          showPeople={Boolean(people)}
          peoplePresetId={peoplePresetId}
          agentsPresetId={agents.effectivePresetId}
          legendNote={legendNote}
        />
      )}
    </section>
  );
}
