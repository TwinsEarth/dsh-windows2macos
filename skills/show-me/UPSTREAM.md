# ShowMe — upstream and adaptation

This skill is adapted from HumanLayer's `skills` repository:

- <https://github.com/humanlayer/skills>
- `plugins/show-me/skills/show-me/SKILL.md`
- MIT, Copyright (c) 2026 HumanLayer

The upstream SKILL.md describes a **user-invoked** `/show-me` skill: the user asks for a visual
explanation of the current topic, and the agent chooses among pseudocode, call tree, component tree,
shallow file tree, Mermaid, or a focused HTML artifact. Its core rule is: _use the smallest view
that makes the point clear, and do not draw for the sake of drawing._

W2M keeps that vocabulary and that restraint, but changes the trigger and the decision path:

| Upstream                            | W2M ShowMe                                                                  |
| ----------------------------------- | --------------------------------------------------------------------------- |
| User types `/show-me`               | W2M result returns; result-driven skill attaches a view                     |
| Agent judges the topic semantically | `selectShowMe()` matches the fleet verdict first, then the result structure |
| Output in the conversation          | Bounded markdown plus optional local HTML artifact                          |
| Model may choose any form           | One primary form, at most one secondary form                                |
| No machine-readable selection       | `visual_type`, `verdict`, `secondary`, `reason`, `rationale`, `html_sha256` |

The seven views are preserved in this order: pseudocode, call tree, component tree, shallow file
tree, Mermaid `sequenceDiagram`, semantic diff, and full code block. HTML remains the last resort,
only when concept density exceeds what Mermaid can express.

The W2M-only layer is the fleet verdict: `consistent` / `divergent` / `divergent-platform` /
`partial` / `failed` / `unverifiable` decides the view before the topic shape does. `divergent-platform`
is a platform-grouped diff, not a winner; `failed` and `unverifiable` are not decorated.

The full MIT text and attribution are in the repository root `THIRD_PARTY_NOTICES.md`. The design
and the non-goals are in `docs/SHOW-ME.md`.

## What is intentionally not copied

- No byte-for-byte copy of the upstream SKILL.md.
- No `/show-me` slash command in W2M; `trigger:"user_command"` is the tool-level expression, and
  `model_autonomous` remains refused.
- No claim that an HTML artifact is synchronized across machines; the tool marks
  `html_cross_machine:"data_plane_not_ready"`.
- No automatic visual for failed/partial/unverifiable fleet verdicts; those keep their error,
  coverage, or anchor-mismatch structure.
