/**
 * 技能 / 模板 / schema 分发 handler（C8，复用 E9 注册表投影）。
 *
 * 只出元数据 + body_bytes/body_sha256，不镜像 SKILL.md 正文。
 */

import {
  publicTeamsSkill,
  findTeamsSkill,
  routeTeamSkill,
  routeResultSkill,
} from '../../plugin/teams/skill-registry.mjs';

export function listSkills(ctx) {
  const skills = (ctx.registry?.skills ?? []).map(publicTeamsSkill);
  return { status: 200, body: { ok: true, skills } };
}

export function getSkill(ctx) {
  const skill = findTeamsSkill(ctx.registry, ctx.skillName);
  if (skill === null || skill === undefined) {
    return { status: 404, body: { ok: false, error: { code: 'SKILL_NOT_REGISTERED' } } };
  }
  return { status: 200, body: { ok: true, skill: publicTeamsSkill(skill) } };
}

export function routeAction(ctx, body) {
  const input = body ?? {};
  let result;
  if (input.result_tool !== undefined) {
    result = routeResultSkill(ctx.registry, { result_tool: input.result_tool });
  } else {
    result = routeTeamSkill(ctx.registry, { event: input.event, action: input.action });
  }

  if (result.ok === true) {
    return { status: 200, body: { ok: true, skill: publicTeamsSkill(result.skill), matched_by: result.matched_by } };
  }

  const status = result.code === 'TEAM_SKILL_NO_MATCH' ? 404 : 400;
  return { status, body: { ok: false, error: { code: result.code, detail: result.detail } } };
}
