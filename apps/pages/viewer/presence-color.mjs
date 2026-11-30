// One stable color per participant, from nteract's cursor palette. The key is
// the person plus, for an agent, the verified agent id, so two agents of one
// person get different colors. Nothing a client chose is part of the key.
import { peerColor, readableForegroundForColor } from "@nteract/identity";

// The MCP session tag joins the key when present, so two sessions of one agent
// get different colors; keys without it are unchanged.
export function presenceColor(principal, actor, session) {
  const base = `${principal ?? ""}/${actor ?? ""}`;
  const key = [base, session && `#${session}`].filter(Boolean).join("/");
  const background = peerColor(key);
  return { background, foreground: readableForegroundForColor(background) };
}
