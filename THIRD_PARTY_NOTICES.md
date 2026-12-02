# Third-Party Notices

This repository contains adapted material from the following open-source project. The adaptation is
limited to the documented scope; the upstream project does not endorse W2M and is not responsible
for W2M's behavior.

## HumanLayer skills — ShowMe

- Project: **HumanLayer `skills`**
- Repository: <https://github.com/humanlayer/skills>
- Upstream skill: `plugins/show-me/skills/show-me/SKILL.md`
- Upstream license: **MIT**
- Copyright: **Copyright (c) 2026 HumanLayer**
- Accessed: 2026-11-29 (`main`)
- W2M adaptation: `skills/show-me/SKILL.md`, `src/plugin/show-me.mjs`, `src/plugin/tools/show-me.mjs`
- What was used: the "show the smallest useful view" principle, the visual vocabulary
  (pseudocode, call tree, component/file tree, Mermaid sequence/flowchart, focused HTML), and the
  idea of keeping the visual next to the short explanation it supports.
- What was changed: the trigger is result-driven rather than `/show-me`-driven; selection is a
  deterministic pure function rather than a model's semantic judgement; the renderer writes a
  bounded local HTML artifact under W2M's state directory and never promises cross-machine sync.
  See `docs/SHOW-ME.md` for the full difference statement.

### MIT License (upstream)

```
MIT License

Copyright (c) 2026 HumanLayer

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## HumanLayer skills — visual-pr

- Project: **HumanLayer `skills`**
- Repository: <https://github.com/humanlayer/skills>
- Upstream skill: `plugins/visual-pr/skills/visual-pr/SKILL.md`
- Upstream license: **MIT** (same text as above)
- Copyright: **Copyright (c) 2026 HumanLayer**
- Accessed: 2026-11-29 (`main`)
- W2M adaptation: `skills/visual-pr/SKILL.md`
- What was used: the diff-first PR description shape, the "why the change" sentence, the compact
  structural outline (file/component/call/state views) and the instruction to keep only the views a
  reviewer needs.
- What was changed: the W2M skill is read-only and never creates or edits a pull request. It does not
  call `gh`, does not push a branch, and does not write a remote. It presents an existing change set
  and stops at a risk table. This is a deliberate safety boundary, not an upstream capability claim.

## HumanLayer skills — Teams skill layer

- Project: **HumanLayer `skills`**
- Repository: <https://github.com/humanlayer/skills>
- Upstream skills: `plugins/show-me/skills/show-me/SKILL.md` (structure and `disable-model-invocation` convention), `plugins/build-iterated-agentic-loop/**` (local append-only iteration memory)
- Upstream license: **MIT** (same text as above)
- Copyright: **Copyright (c) 2026 HumanLayer**
- Accessed: 2026-11-29 (`main`)
- W2M adaptation: `skills/teams/SKILL.md`, `skills/team-dispatch/SKILL.md`,
  `skills/team-review/SKILL.md`, `skills/team-reconcile/SKILL.md`, `skills/team-retro/SKILL.md`,
  `skills/team-status/SKILL.md`, `src/plugin/teams/registry.json`, `src/plugin/teams/skill-registry.mjs`
- What was used: the `plugins/<name>/skills/<name>/SKILL.md` layout, YAML frontmatter with
  `disable-model-invocation`, the "skill is a job description, not code" split, the smallest-view
  principle applied to coordination cost, and a local append-only memory file for iteration history.
- What was changed: Teams skills add `event_driven` invocation and a `fleet_aware` flag, which the
  upstream has no equivalent of. Triggers are W2M tool events (`w2m_reduce.divergent`,
  `task.reassigned`) rather than slash commands. The registry is validated by W2M's own loader and
  cross-checked against each on-disk `SKILL.md`; the skills only describe coordination protocol and
  never execute `w2m_run` themselves.

This notice is also available from the installed package at
`node_modules/@twinsearth/w2m-dsh-plugin/THIRD_PARTY_NOTICES.md`.
