# Skill sub-plugins

W2M ships skills as package files, not as tools. A skill is one directory under `skills/` holding a
`SKILL.md` with YAML frontmatter and a body. The host reads the file; the plugin also validates it and
exposes the set through `w2m_skills` so a caller can see what is installed. Adding a skill is a directory
and a file — no code change, no registry table, no rebuild of the selector.

This design follows the open [HumanLayer skills](https://github.com/humanlayer/skills) layout and the
Agent Skills frontmatter contract. The `show-me` skill is adapted from HumanLayer's `show-me`; see
`THIRD_PARTY_NOTICES.md` and `skills/show-me/UPSTREAM.md` for the exact attribution and differences.
`visual-pr` is adapted from the same repository. `fleet-retro` is W2M-original.

## Directory contract

```
skills/
  show-me/
    SKILL.md
    UPSTREAM.md          # optional provenance note
  visual-pr/
    SKILL.md
  fleet-retro/
    SKILL.md
  teams/                 # 3.8.3 Teams umbrella
    SKILL.md
  team-dispatch/
    SKILL.md
  team-review/
    SKILL.md
  team-reconcile/
    SKILL.md
  team-retro/
    SKILL.md
  team-status/
    SKILL.md
  <your-skill>/
    SKILL.md
```

The six coordination `teams*` skills carry only portable frontmatter. Their fleet-only facts
(`invocation`, `fleet_aware`, `trigger_events`, `applies_to`) live in
`src/plugin/teams/registry.json` and are validated by `src/plugin/teams/skill-registry.mjs`;
`w2m_team_skills` exposes them. `show-me` is the seventh registry entry: `invocation:"result_driven"`
and no `trigger_events`, because it runs after a W2M result rather than owning an event. Do not put
those keys in `SKILL.md`: the generic loader rejects unknown frontmatter and the skill would stop
loading.

- The directory name and the frontmatter `name` must be the same lowercase kebab-case slug.
- The body must be at least 200 characters; a stub that only repeats the title is not a skill.
- Unknown frontmatter fields are rejected rather than silently ignored. Casing mistakes such as
  `disableModelInvocation` are rejected by name.
- `disable-model-invocation: true` keeps the host from auto-invoking the skill; it remains
  user-invocable. `user-invocable: false` hides it from the user surface.
- `license` is optional and is recorded for adapted skills.

## Validation and discovery

`src/plugin/skill-registry.mjs` implements a zero-dependency parser for the frontmatter subset skills
actually use: scalar `key: value` lines and folded continuations. It mirrors `scripts/skill-check.mjs`
and the host loader. A malformed directory is reported in `problems` and omitted; it never crashes the
plugin at mount time.

`src/plugin/tools/skills.mjs` registers `w2m_skills`:

- `action=list` (default): name, description, `when_to_use`, invocation policy, license, path, body
  bytes and SHA-256. No body is returned.
- `action=read`, `name=<slug>`: returns the body of one validated skill. The name is checked against a
  slug regex before a path join, so `../` cannot escape `skills/`.
- The `w2m_skills` snapshot is fixed for the plugin lifetime. A new skill becomes visible there after
  the host reloads the package, the same rule as a new tool. The host-native catalog below re-scans
  on every list instead.

## Host mount

DSH's native `SkillRegistry` resolves from registered providers, not from a plugin's own files. A
directory alone is therefore not enough: the host never walks `skills/` on its own. `src/plugin/skill-provider.mjs`
bridges the two:

- `ctx.inject(['skills'], cb)` declares the optional host service; older hosts without it still load
  the rest of the plugin.
- Inside `cb`, `skills.registerProvider(factory)` registers provider `w2m-plugin` at rank 500. Each
  valid skill becomes a candidate carrying `name`, `description`, `invocation`, `provider`, `source`
  (`plugin`), `resourceBase` (the skill directory) and `locator` (the absolute `SKILL.md`).
- `provider.list()` re-scans `skills/` each time, so a newly added directory appears without changing
  code; `provider.get(candidate)` returns the loaded body. Lookups are by slug, never by a caller
  path, so the `../` boundary is the same as `w2m_skills`.
- A malformed directory is reported in `w2m_status.skills.problems` and omitted; it never prevents
  the remaining skills, the tools or the plugin from mounting.
- `w2m_status` reports `skills: {supported, mounted, provider, count, names, problems, reason}`. If a
  host reports `mounted:false`, the reason says whether the service is absent or registration failed.

## Automatic presentation

A Skill does not render by itself. Presentation is a separate, pure selector:

- `show-me` is bound to `w2m_wait` / `w2m_report` / `w2m_reduce` / `w2m_joint_status` through
  `createJsonOutput().presentationMeta()`. It selects a fleet table, score matrix, diff, call tree,
  file tree, pseudocode, Mermaid or focused HTML based on the result shape.
- `w2m_team_status` uses the same renderer in the Teams sub-plugin, so `roster.members` becomes a
  fleet table instead of a raw JSON dump.
- The selector never calls an LLM. The same result selects the same view. Failed, partial and
  unverifiable results do not get decorative diagrams.

The host must consume `presentResult` to show the card. `w2m_show_me` remains the explicit fallback
when a host cannot render tool metadata: it returns the selected Markdown and, on request, writes a
self-contained HTML file under `<stateDir>/show-me`.

## Adding the next skill

1. Create `skills/<slug>/SKILL.md` with `name` and `description`.
2. Write a body that states when to use it, the procedure, and the boundaries. Keep it specific.
3. Run `node scripts/skill-check.mjs skills`.
4. Run `node --test --test-force-exit test/skill-registry.test.mjs test/skills-tool.test.mjs test/skill-provider.test.mjs`.
5. Reload the host. Both the native skill catalog and `w2m_skills` list it; `w2m_status.skills` should
   report `mounted:true` and the new count. No other code change is required.

If the skill needs a deterministic renderer, add a pure selector module and call it from the tool's
`output.presentationMeta` — do not put rendering logic in the skill body. If it needs a new tool, that
is a tool addition, not a skill addition, and it must be registered and surface-tested explicitly.
