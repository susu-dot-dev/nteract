// The avatar and the ticking clock every comment byline shares, the panel's
// and the inbox's. It imports no editor code, so the inbox chunk, which
// /inbox loads from the shell, stays free of it.
import { useContext, useEffect, useState } from "react";
import { CommentAuthorPictures, ProfilePicture, ViewerProfile } from "./ProfilePicture.jsx";
import { attribution } from "./comment-thread-display.mjs";

/** The current time, refreshed each minute so relative times stay honest. */
export function useNow(intervalMs = 60_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/** The corner badge on an agent's avatar: the initial of the person it acts
 * for. The byline's "for Kyle" names the person too. */
function AvatarBadge({ who }) {
  return <span className="comment-avatar-badge">{who.personInitials.slice(0, 1)}</span>;
}

export function Avatar({ author, size = 24 }) {
  const viewer = useContext(ViewerProfile);
  const pictures = useContext(CommentAuthorPictures);
  const picture =
    author?.principal === viewer?.principal ? viewer?.picture : pictures?.get(author?.principal);
  const who = attribution(author);
  return (
    <span
      className={"comment-avatar" + (who.agent ? " comment-avatar-agent" : "")}
      style={{
        "--avatar-size": `${size}px`,
        "--avatar-color": who.color,
        "--avatar-foreground": who.foreground,
      }}
      title={who.label}
      aria-hidden="true"
    >
      {!who.agent && author?.principal && picture ? (
        <ProfilePicture
          imageUrl={picture}
          className="comment-avatar-picture"
          fallback={who.initials}
        />
      ) : (
        who.initials
      )}
      {who.agent && <AvatarBadge who={who} />}
    </span>
  );
}
