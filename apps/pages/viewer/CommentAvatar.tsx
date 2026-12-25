// The avatar and the ticking clock every comment byline shares, the panel's
// and the inbox's. It imports no editor code, so the inbox chunk, which
// /inbox loads from the shell, stays free of it.
import { useContext, useEffect, useState } from "react";
import { AgentMark, modelMarkFor } from "./AgentMark.tsx";
import {
  agentPictureKey,
  agentProfileLabel,
  normalizeAgentAvatarPath,
} from "../shared/agent-avatars.ts";
import { ProfilePicture, SubjectProfilesContext } from "./ProfilePicture.tsx";
import { subjectAgentProfile, type SubjectProfiles } from "./response-values.ts";
import { attribution, modelNote } from "./comment-thread-display.ts";

export function subjectUnverifiedAgentAvatar(
  profiles: SubjectProfiles | null | undefined,
  author:
    | {
        principal?: string;
        driver?: string;
        actor?: { id?: unknown } | null;
        agent?: { name?: unknown } | null;
      }
    | null
    | undefined,
): string | null {
  if (!profiles?.agentAvatars || !author?.principal || author.actor?.id) return null;
  const label = agentProfileLabel({ agentName: author.agent?.name, driver: author.driver });
  const key = label ? agentPictureKey(author.principal, label) : null;
  return key ? normalizeAgentAvatarPath(profiles.agentAvatars[key]) : null;
}
import { actorIdOf } from "./agent-identity.ts";

export type CommentAuthor = {
  principal?: string;
  displayName?: string;
  driver?: string;
  actor?: { id?: string } | null;
  agent?: { name?: string; model?: string; id?: string; icon?: string } | null;
};
export type CommentAttribution = {
  agent: boolean;
  name: string;
  person: string;
  onBehalfOf: string | null;
  via: string | null;
  model: string | null;
  icon: string | null;
  label: string;
  initials: string;
  personInitials: string;
  color: string;
  foreground: string;
  key: string;
};
export type AvatarStyle = import("react").CSSProperties &
  Record<string, string | number | undefined>;

/**
 * The current time, refreshed each minute so relative times stay honest.
 */
export function useNow(intervalMs: number = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * The corner badge on an agent's avatar: the mark of the model it reported,
 * or the person's initial when the model is unknown or its mark is already
 * the avatar (Claude Code on a Claude model). The byline's "for Kyle" names
 * the person either way.
 */
function AvatarBadge({
  who,
  mark,
  driverMark = null,
}: {
  who: CommentAttribution;
  mark: string | null;
  driverMark?: string | null;
}) {
  const model = modelMarkFor(who.model);
  if (model && model !== mark)
    return (
      <span className="comment-avatar-badge comment-avatar-badge-mark">
        <AgentMark mark={model} size={9} />
      </span>
    );
  if (driverMark && driverMark !== mark)
    return (
      <span className="comment-avatar-badge comment-avatar-badge-mark">
        <AgentMark mark={driverMark} size={9} />
      </span>
    );
  return <span className="comment-avatar-badge">{who.personInitials.slice(0, 1)}</span>;
}

export function Avatar({ author, size = 24 }: { author?: CommentAuthor | null; size?: number }) {
  const profiles = useContext(SubjectProfilesContext);
  const picture = author?.principal ? profiles?.users[author.principal]?.pictureUrl : null;

  const [failedAgentAvatar, setFailedAgentAvatar] = useState<string | null>(null);
  const who: CommentAttribution = attribution(author, profiles);
  const actor = actorIdOf(author);
  const rawAgentAvatar = actor
    ? subjectAgentProfile(profiles, author?.principal, actor)?.pictureUrl
    : who.agent
      ? subjectUnverifiedAgentAvatar(profiles, author)
      : null;
  const agentAvatar =
    rawAgentAvatar && rawAgentAvatar !== failedAgentAvatar ? rawAgentAvatar : null;
  const title = [who.label, modelNote(who)].filter(Boolean).join("\n");
  const style: AvatarStyle = {
    "--avatar-size": `${size}px`,
    "--avatar-color": who.color,
    "--avatar-foreground": who.foreground,
  };
  const agentAvatarFallback = who.initials;
  return (
    <span
      className={
        "comment-avatar" +
        (who.agent ? " comment-avatar-agent" : "") +
        (agentAvatar ? " comment-avatar-agent-image" : "")
      }
      style={style}
      title={title}
      aria-hidden="true"
    >
      {agentAvatar ? (
        <ProfilePicture
          imageUrl={agentAvatar}
          className="comment-avatar-picture"
          fallback={agentAvatarFallback}
          onError={() => setFailedAgentAvatar(agentAvatar)}
        />
      ) : !who.agent && author?.principal && picture ? (
        <ProfilePicture
          imageUrl={picture}
          className="comment-avatar-picture"
          fallback={who.initials}
        />
      ) : (
        who.initials
      )}
      {who.agent && <AvatarBadge who={who} mark={null} />}
    </span>
  );
}
