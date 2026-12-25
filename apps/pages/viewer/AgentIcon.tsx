// Curated Lucide persona icons for agents, kept separate from AgentMark.tsx
// so /inbox (CommentAvatar.tsx) does not bundle model/icon-catalog.ts.
import { createElement } from "react";
import { ICON_NODES, normalizeIconName } from "../model/icon-catalog.ts";

export type AgentIconName = string;

/**
 * The canonical Lucide catalog icon name for a client-asserted agent persona,
 * or null when absent or outside the curated allowlist.
 */
export function agentIconFor(value: unknown): AgentIconName | null {
  return typeof value === "string" && normalizeIconName(value) === value
    ? (value as AgentIconName)
    : null;
}

/**
 * A curated Lucide persona icon as an inline stroke SVG in `currentColor`.
 */
export function AgentIcon({
  icon,
  size = 14,
  strokeWidth = 2.1,
  className = "",
}: {
  icon: AgentIconName | null | undefined;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const nodes = icon ? ICON_NODES[icon] : undefined;
  if (!nodes) return null;
  const classes = "agent-icon agent-icon-" + icon + (className ? " " + className : "");
  const box = { width: size, height: size };
  return (
    <svg
      className={classes}
      width={size}
      height={size}
      style={box}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {nodes.map(([tag, attrs], index) => createElement(tag, { key: index, ...attrs }))}
    </svg>
  );
}
