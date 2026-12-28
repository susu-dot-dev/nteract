---
name: ui-design
description: Product-wide UX principles for information hierarchy, task progression, conceptual grouping, consistent terminology, visual help, progressive disclosure, contextual feedback, and resilience. Use with frontend-dev when designing, auditing, or revising any surface (pages, navigation, lists, editors, panels, onboarding, dialogs, settings).
---

# UI Design

Use this skill to decide *what* a surface communicates, *in what order*, and *with what mental model* before designing layout or writing code. Pair with `frontend-dev` for visual tokens, shared primitives, state architecture, and verification.

## Core Principles

### 1. Hierarchy: Answer the most important question first
- Reduce every surface to a small number of top-level concepts (typically 2–3). Make the primary fact or state immediately legible in plain language before secondary controls or chrome.
- Structure the page from the **user's mental model** (what something is, who it affects, what they can do next), never from storage, protocol, or backend implementation concepts.
- Let visual weight mirror real priority. Secondary actions and supporting detail should never compete with the primary fact or primary action.
- Preserve structural hierarchy in sparse states: subordinate controls should keep lighter weight and consistent grouping cues even when only one sibling is shown, rather than reading as peers of their section heading.

### 2. Progression: Follow the natural flow of work
- Order every surface along the sequence users actually think and act: **orient** (current state) → **act or configure** (choices that change state) → **complete or hand off** (primary next action).
- Distinguish finishing actions from in-place choices. Secondary paths sit alongside the primary path with quieter emphasis.
- Avoid forcing users to hunt across separated regions of a screen to finish a single task.

### 3. Grouping: Organize by user concept, not system structure
- Place sibling concepts together under one heading when they govern the same domain — even when they apply to different actor types or are backed by different endpoints.
- When a top-level item expands, reveal **only** what belongs to that concept. Keep unrelated settings in their own sibling section so cause and effect stay obvious.
- Follow the natural zoom path from broad container to specific detail.

### 4. Consistency: One mental model and vocabulary across the product
- Reuse the same words for the same concepts everywhere — across views, levels, and actor types. Avoid parallel naming schemes or stitched-together compound phrases.
- Choose terms from a **single familiar hierarchy** whose ordering makes sense on sight, without requiring a legend to decode rank or precedence.
- When the underlying data model or API contradicts the user's mental model, surface the gap and prefer fixing the model rather than papering over it with confusing UI exceptions.

### 5. Clarity: Make meaning visual, scannable, and live
- Keep the default view concise: state what is currently true in plain language instead of burying users in explanatory paragraphs.
- When concepts are unfamiliar, layered, or ordered, offer on-demand **visual structure** (comparison matrix, diagram, structured summary) rather than a wall of prose.
- Keep **one consistent grammar** across parallel items or columns — do not mix actions with properties, or switch phrasing mid-structure.
- Tie explanatory UI back to **live state**: reflect active selections directly so the reference reinforces the rest of the screen.
- When distinguishing multiple categories visually, combine **color with a second cue** (shape, label, position, or pattern) so meaning stays clear in grayscale and at a glance. Use calm, unambiguous states when categories coincide.

### 6. Honest progressive disclosure: Every affordance must earn its click
- Progressive disclosure exists to focus attention, not hide empty space or add friction. Never expose a drill-in, button, or view that leads to no meaningful state or action, do not hide one or two direct controls behind an extra summary/edit toggle, and avoid duplicating links to the same destination.
- **Make scope and ownership explicit.** When an item inherits behavior or settings from an enclosing scope, state concisely what is currently true, identify which scope drives it, and provide a single direct link to the owning scope instead of explaining the internal model in prose. Navigate to the owning scope itself rather than jumping seamlessly into a near-identical overlay that hides the context switch.
- **Keep inheritance distinct from local overrides.** Make it immediately visible whether a value is inherited or locally overridden (even when both resolve to the same value), and use unmistakable, self-contained labels for returning to inheritance rather than ambiguous words that imply discarding unsaved changes.
- Do not add confirmation or completion steps for changes that already apply automatically; fake finish steps imply work is unsaved.
- Reserve warning friction for genuinely irreversible actions. Verify actual system behavior before adding confirmations.
- Remove chrome, banners, and secondary features that do not help the user accomplish the surface's real goal.

### 7. Feedback and resilience: Respect attention and real data
- Place feedback **where the user's eyes already are**, directly attached to the element or region that changed — not detached at the edge of the screen.
- Match feedback weight to the interaction: quiet status for continuous background work, clear inline confirmation for discrete user-initiated changes.
- Preserve valid loaded state when an operation fails: revert only the affected control and explain the failure in context instead of resetting the entire view.
- Design for unpredictable real-world input: keep fixed structural chrome compact and let user-controlled text wrap or truncate safely without distorting layout.

## Auditing Any Surface

Ask these questions before shipping or redesigning a view, navigation flow, list, editor, panel, or modal:

1. **Hierarchy:** In two seconds, what are the 2–3 top-level facts or decisions a first-time user sees? Is the single most important one first?
2. **Progression:** Does the layout flow naturally from understanding → acting → finishing, with the primary next action clearly weighted?
3. **Grouping:** Is every control grouped with its conceptual siblings rather than its API/storage neighbor? Does expanding a section expose only that section's concerns?
4. **Vocabulary:** Are terms consistent across the whole product and self-ordering without extra explanation? Are we hiding a backend mismatch behind bad labels?
5. **Help & scannability:** Where meaning isn't obvious, can users grasp it visually at a glance instead of parsing prose? Does the explanation reflect live state with consistent grammar?
6. **Affordances:** Does every button, link, and disclosure lead somewhere real and changeable? Is there any fake save/done step or unnecessary warning?
7. **Feedback & failure:** Does feedback appear where the user is looking, and does a failure preserve everything else that was already valid?
8. **Real data:** Does the layout hold up with long, missing, empty, or unexpected user content?
9. **Scope & inheritance:** Can a first-time user tell which scope they are viewing, what drives each value, whether it is inherited or pinned locally, and when navigation moves them to a different scope — without extra toggles, duplicate links, or ambiguous labels?
