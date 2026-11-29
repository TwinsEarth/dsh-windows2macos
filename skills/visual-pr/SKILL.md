---
name: visual-pr
description: Use when the user asks to review, explain, or present a pull request, branch diff, or change set as a visual artifact. Produces a compact diff-first summary with file/component trees, a call or state-machine sketch when the change crosses boundaries, and a short risk table. Read-only: it never posts to a forge or approves a change.
license: MIT
disable-model-invocation: true
---

# Visual PR

Turn a change set into something a reviewer can scan before reading the code. This is a presentation
skill, not a merge gate. It does not call a forge API, does not approve, and does not write to a remote.
When the user wants a real review, pair this with `w2m_run` or the repository's own review tool; this
skill only decides how the change is shown.

## Start from the diff, not from the title

1. Collect the changed files and the hunks that carry behavior. Ignore lockfiles, generated assets and
   pure formatting unless they hide a semantic change.
2. Identify the change unit: one function, one component, one protocol, or one data shape. A PR that
   contains two unrelated units should be shown as two sections, not one diagram.
3. Decide the smallest view that answers "what changed and what could break":
   - **Default:** a shallow file tree with `+/-` counts and a short per-file note.
   - **Component boundary changed:** a component tree diff, before/after, only the touched nodes.
   - **Call path changed:** a call tree or Mermaid `sequenceDiagram` limited to the participating
     actors; never draw the whole repository.
   - **State or protocol changed:** a small state machine or ordered message list with the new branch
     highlighted.
   - **Mostly prose/config:** a two-column table of "before → after → why" is enough.
4. Put the highest-risk item next to the diagram: a widened type, a changed default, a removed guard,
   a migration with no backfill, or a new network call without a timeout. One table row per risk, with
   evidence from the diff, not a generic warning.

## Output contract

- Lead with one sentence: what the change does and who is affected.
- Then the selected view. Keep it to one primary visual plus at most one supporting view.
- Then a risk table with `risk`, `evidence`, `test` columns. If a risk has no test, say so; do not
  invent a test result.
- End with the exact files a reviewer should open first, in order.
- Do not paste the full diff. Link to the diff or name the hunks; the visual is the map, not the
  territory.
- If the change set is empty or the diff cannot be read, return a text summary that says so. Do not
  draw an empty tree.

## Boundaries

- A diagram is a claim about code. If the code does not support the arrow, remove the arrow.
- `visual-pr` never writes to GitHub, never creates a review, and never resolves a thread. Those are
  separate, explicitly authorized actions.
- This skill is user-invocable by default and model-invocable only when the host enables it. The
  `disable-model-invocation: true` flag keeps an ordinary code question from turning into a poster.
