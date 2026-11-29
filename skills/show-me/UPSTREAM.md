# ShowMe — upstream and adaptation

This skill is adapted from HumanLayer's `skills` repository:

- <https://github.com/humanlayer/skills>
- `plugins/show-me/skills/show-me/SKILL.md`
- MIT, Copyright (c) 2026 HumanLayer

The upstream SKILL.md describes a **user-invoked** `/show-me` skill: the user asks for a visual
explanation of the current topic, and the agent chooses among pseudocode, call tree, component tree,
shallow file tree, Mermaid, or a focused HTML artifact. Its core rule is: *use the smallest view
that makes the point clear, and do not draw for the sake of drawing.*

W2M keeps that vocabulary and that restraint, but changes the trigger and the decision path:

| Upstream | W2M ShowMe |
|---|---|
| User types `/show-me` | W2M result returns; skill triggers automatically |
| Agent judges the topic semantically | `selectShowMe()` matches the result's structure deterministically |
| Output in the conversation | Bounded markdown plus optional local HTML artifact |
| Model may choose any form | One primary form, at most one secondary form |
| No machine-readable selection | `visual_type`, `reason`, `markdown`, `html_sha256` in the tool result |

The full MIT text and attribution are in the repository root `THIRD_PARTY_NOTICES.md`. The design
and the non-goals are in `docs/SHOW-ME.md`.

## What is intentionally not copied

- No byte-for-byte copy of the upstream SKILL.md.
- No `/show-me` slash command in W2M; automatic selection is the contract here.
- No claim that an HTML artifact is synchronized across machines.
- No automatic visual for failed/partial/unverifiable results; those keep their error structure.
