/**
 * `w2m_joint_round` 工具面：PlanA/PlanB 的显式状态机入口。
 *
 * 设计约束：
 * - 模型可以“提交分析/方案/评分/进度”，不能签名审批、不能派发命令、不能发布；
 * - PlanB 默认关闭：只有显式 open(mode=planB) 且本机已挂载共享 WebRTC pool 时才开窗；
 * - 所有返回只投影 round 状态，不回传 argv、文件字节、token 或本地路径。
 */
import { negotiateRoute, resolveCollabPolicy } from './collab-policy.mjs';

const json = (value) => JSON.stringify(value, null, 2);

function parseJson(value, fallback) {
  if (typeof value !== 'string' || value.trim() === '') return { ok: true, value: fallback };
  try {
    return { ok: true, value: JSON.parse(value) };
  } catch {
    return { ok: false, code: 'JOINT_JSON_INVALID' };
  }
}

export function registerFleetJointTools(ctx, { defineTool, service, output, machineId, participants }) {
  if (service === null || typeof service !== 'object') throw new TypeError('FleetJointService is required');
  ctx.tools.register(
    defineTool({
      name: 'w2m_joint_round',
      description:
        '联合编队任务状态机（PlanA/PlanB）。action=open 创建本轮；action=analyze 提交发起机的分析+steps 并生成既有 joint-dev 计划；' +
        'action=propose/score/close_proposals/tally/finalize 完成 PlanB 的 P2P 竞选；action=report/tick 记录进度与弃权候选；' +
        'action=status/list 读取。action=policy 预览三模式策略，action=negotiate 让 Agent 按预算协商单机/多机。' +
        '它不签名审批、不派发命令、不发布；PlanB 默认关闭，且必须 P2P 可用。' +
        '普通任务 importance=normal 单机；核心/关键任务 importance=critical 才多机重算。' +
        'collab_mode：tycoon=全量重算/全同步，professional=路由协商，economy=只跑一次/融合。' +
        '当用户消息带 [联合舰队] 标记、或要求“联合舰队/多方案竞选/不差 Token 要最优结果”时，open 使用 mode=planB。',
      parameters: {
        action: {
          type: 'string',
          enum: [
            'open',
            'list',
            'status',
            'analyze',
            'mark_dispatched',
            'sync_state',
            'propose',
            'close_proposals',
            'score',
            'tally',
            'refine',
            'refine_tally',
            'finalize',
            'policy',
            'negotiate',
            'report',
            'tick',
            'candidates',
            'closeout',
            'memory',
            'memory_list',
            'audit',
          ],
          description: '要执行的动作；默认 status',
        },
        round_id: { type: 'string', description: 'action=*: 联合任务 id（jr_...）' },
        mode: {
          type: 'string',
          enum: ['auto', 'planA', 'planB'],
          description:
            'action=open: auto=按模式/重要性自动选 planA/planB；planA=普通联合开发；planB=联合舰队竞选（需 P2P）',
        },
        title: { type: 'string', description: 'action=open: 任务标题' },
        brief: {
          type: 'string',
          description: 'action=open: 任务说明/验收口径（只存本机 round 文件，不写审计）',
        },
        priority: { type: 'string', description: 'action=open: 优先级（normal/high/urgent）' },
        token_budget: { type: 'string', description: 'action=open: Token 预算口径，默认 normal' },
        collab_mode: {
          type: 'string',
          enum: ['tycoon', 'professional', 'economy'],
          description: 'action=open: 土豪/专业/经济三模式；默认 professional',
        },
        importance: {
          type: 'string',
          enum: ['normal', 'critical'],
          description: 'action=open: 普通任务单机；关键任务按模式多机重算+评分择优',
        },
        strategy: {
          type: 'string',
          enum: ['auto', 'single', 'multi'],
          description: 'action=open: 执行策略；省略时按模式/重要性推导，economy 强制 single',
        },
        sync_scope: {
          type: 'string',
          enum: ['personal', 'team'],
          description: 'action=open: personal=留在发起机按需访问；team=挂到项目同步服务器',
        },
        server: {
          type: 'string',
          enum: ['none', 'relay', 'custom'],
          description: 'action=open: team 项目的同步服务器；默认 relay，custom 需 sync_url',
        },
        project_id: { type: 'string', description: 'action=open: team 项目的 project id' },
        sync_url: { type: 'string', description: 'action=open: custom 同步服务器 URL（不写入审计）' },
        token_budget_remaining: {
          type: 'number',
          description: 'action=open/negotiate: 剩余 Token 预算；<=0 时专业模式关键任务降级单机',
        },
        history_samples: {
          type: 'number',
          description: 'action=open/negotiate: 同类任务历史样本数；<5 时 routing_basis=cold_start',
        },
        history_divergence_rate: {
          type: 'number',
          description: 'action=open/negotiate: 历史 divergent 率；仅在有足够样本时参与路由',
        },
        history_quality_gain: {
          type: 'number',
          description:
            'action=open/negotiate: 历史多机相对单机的质量增益（[-1,1]）；>=0.05 时按质量收益路由',
        },
        history_rework_rate: {
          type: 'number',
          description:
            'action=open/negotiate: 单机任务历史返工率（[0,1]）；>=0.30 时按返工风险优先多机',
        },
        bandwidth_class: {
          type: 'string',
          enum: ['good', 'fair', 'poor'],
          description: 'action=open/negotiate: 带宽等级；poor 时专业模式关键任务降级单机',
        },
        participants_json: {
          type: 'string',
          description: 'action=open: JSON 数组 [{machine_id,name}]；省略则读取本编队在线机器',
        },
        analysis_json: {
          type: 'string',
          description: 'action=analyze/finalize: JSON {summary, approach?, risks?, workstreams?}',
        },
        steps_json: {
          type: 'string',
          description:
            'action=analyze/finalize: 旧步骤数组 [{step_id, machine_id, command_argv, depends_on?, write_scope?}]；与新 task_tree_json 至少给一个',
        },
        task_tree_json: {
          type: 'string',
          description:
            'action=analyze: 3.9.0 任务树 JSON。节点可带 tier/importance/merge_policy=single|score-fuse/budget_hint，叶子含 steps 或直接是 step；与旧 steps_json 兼容',
        },
        tier: { type: 'string', description: 'action=analyze: 任务层级（P0/P1...），可选' },
        budget_hint_json: {
          type: 'string',
          description: 'action=analyze: 预算提示 JSON（只作为计划元数据，不改变执行路由）',
        },
        merge_policy: {
          type: 'string',
          enum: ['single', 'score-fuse'],
          description: 'action=open/analyze: single=单稿；score-fuse=按评分选优并生成唯一融合稿',
        },
        judge_machine_id: {
          type: 'string',
          description: 'action=open: 唯一有权提交最终评分的裁判机；裁判不得是候选生产机',
        },
        gate_state: {
          type: 'string',
          enum: ['consistent', 'divergent', 'divergent-platform', 'partial', 'failed', 'unverifiable'],
          description: 'action=close_proposals/tally: 六态门判定；consistent 跳过评分，divergent-platform 按平台分组',
        },
        candidate_states_json: {
          type: 'string',
          description: 'action=close_proposals/tally: JSON {proposal_id: state|{state,platform}}，用于排除 failed/unverifiable',
        },
        preferred_platform: {
          type: 'string',
          description: 'action=tally: divergent-platform 时由操作者显式选择的平台；不选则不做跨平台择优',
        },
        platform: { type: 'string', description: 'action=propose: 候选所属平台标签，用于 divergent-platform 分组' },
        proposal_state: {
          type: 'string',
          enum: ['consistent', 'divergent', 'divergent-platform', 'partial', 'failed', 'unverifiable'],
          description: 'action=propose: 该候选的六态校验结果；failed/unverifiable 会被 tally 门排除',
        },
        verification_json: {
          type: 'string',
          description: 'action=propose: 可选候选校验结果 JSON {state, platform, reason}',
        },
        base_commit: { type: 'string', description: 'action=analyze/finalize: 计划锚定的 base commit' },
        plan_sha256: {
          type: 'string',
          description: 'action=mark_dispatched: 已批准的计划 id；必须已有签名审批',
        },
        dispatch_evidence_json: {
          type: 'string',
          description: 'action=mark_dispatched: 可选派发证据 JSON（task id 等，不含业务数据）',
        },
        text: { type: 'string', description: 'action=propose: 方案正文（按 Markdown 标题自动切段）' },
        sections_json: { type: 'string', description: 'action=propose: 结构化方案 [{title,content}]' },
        scores_json: { type: 'string', description: 'action=score/refine: JSON {候选id或proposal_id: 0..100}' },
        stage: {
          type: 'string',
          enum: ['initial', 'refine'],
          description: 'action=score: initial=方案初评；refine=融合候选二次评分',
        },
        allow_partial: {
          type: 'boolean',
          description: 'action=tally: 允许评分不足时汇总（默认 false，生产应等齐）',
        },
        force: {
          type: 'boolean',
          description: 'action=close_proposals: 提前收案（默认 false，正常等满 10 分钟窗口）',
        },
        step_id: { type: 'string', description: 'action=report: 负责的步骤 id' },
        status: {
          type: 'string',
          enum: ['running', 'progress', 'done', 'blocked', 'failed'],
          description: 'action=report: 进度状态',
        },
        percent: { type: 'number', description: 'action=report: 0..100' },
        summary: { type: 'string', description: 'action=report: 进度摘要（非最终结果也要每 30 分钟一次）' },
        checks_json: {
          type: 'string',
          description:
            'action=closeout: JSON {tests,real_machine,package,gate,deploy,release}，release 只表示可交人类发布',
        },
        retrospective: { type: 'string', description: 'action=closeout: 复盘文本' },
        rules_json: { type: 'string', description: 'action=closeout: JSON 字符串数组，沉淀规则' },
        errors_json: { type: 'string', description: 'action=closeout: JSON 字符串数组，沉淀错误本' },
        scope: {
          type: 'string',
          enum: ['individual', 'fleet'],
          description: 'action=memory: 个体记忆或编队记忆',
        },
        memory_text: { type: 'string', description: 'action=memory: 记忆正文（不得包含凭据/密钥/token）' },
        include_final: { type: 'boolean', description: 'action=status: 是否返回最终方案正文，默认 true' },
        limit: { type: 'number', description: 'action=list/memory_list/audit: 返回条数上限' },
      },
      output: output ?? { type: 'json' },
      async execute(args) {
        const action = typeof args?.action === 'string' ? args.action : 'status';
        const roundId = typeof args?.round_id === 'string' ? args.round_id : null;
        if (action === 'list') {
          return json({ ok: true, ...service.list(), p2p: service.p2pState(), local_machine_id: machineId });
        }
        if (action === 'memory_list')
          return json({
            ok: true,
            ...service.readMemory({ limit: args?.limit ?? 100 }),
            local_machine_id: machineId,
          });
        if (action === 'audit')
          return json({
            ok: true,
            ...service.store.readAudit({ limit: args?.limit ?? 100 }),
            local_machine_id: machineId,
          });
        if (action === 'policy') {
          const resolved = resolveCollabPolicy({
            mode: args?.collab_mode,
            importance: args?.importance,
            priority: args?.priority,
            strategy: args?.strategy,
            scope: args?.sync_scope,
            server: args?.server,
            project_id: args?.project_id,
            sync_url: args?.sync_url,
            token_budget: args?.token_budget,
          });
          return json({ ...resolved, local_machine_id: machineId });
        }
        if (action === 'negotiate') {
          return json({
            ok: true,
            ...negotiateRoute({
              mode: args?.collab_mode,
              importance: args?.importance,
              token_budget_remaining: args?.token_budget_remaining,
              bandwidth_class: args?.bandwidth_class,
              history_samples: args?.history_samples,
              history_divergence_rate: args?.history_divergence_rate,
              history_quality_gain: args?.history_quality_gain,
              history_rework_rate: args?.history_rework_rate,
            }),
            local_machine_id: machineId,
          });
        }
        if (action === 'tick' && roundId === null) return json(service.tick({}));
        if (action === 'open') {
          const mode = typeof args?.mode === 'string' ? args.mode : 'planA';
          let list = null;
          if (typeof args?.participants_json === 'string' && args.participants_json.trim() !== '') {
            const parsed = parseJson(args.participants_json, null);
            if (parsed.ok !== true) return json(parsed);
            list = parsed.value;
          } else if (typeof participants === 'function') {
            try {
              list = await participants();
            } catch {
              list = null;
            }
          }
          if (!Array.isArray(list) || list.length === 0) {
            return json({
              ok: false,
              code: 'JOINT_PARTICIPANTS_REQUIRED',
              detail: 'pass participants_json or ensure the fleet roster is readable',
            });
          }
          const opened = await service.open({
            mode,
            task: {
              title: args?.title,
              brief: args?.brief,
              priority: args?.priority,
              token_budget: args?.token_budget,
            },
            participants: list,
            collab_mode: args?.collab_mode,
            importance: args?.importance,
            strategy: args?.strategy,
            scope: args?.sync_scope,
            server: args?.server,
            project_id: args?.project_id,
            sync_url: args?.sync_url,
            bandwidth_class: args?.bandwidth_class,
            token_budget_remaining: args?.token_budget_remaining,
            history_samples: args?.history_samples,
            history_divergence_rate: args?.history_divergence_rate,
            history_quality_gain: args?.history_quality_gain,
            history_rework_rate: args?.history_rework_rate,
            judge_machine_id: args?.judge_machine_id ?? null,
            merge_policy: args?.merge_policy ?? null,
          });
          return json({ ...opened, local_machine_id: machineId });
        }
        if (roundId === null) return json({ ok: false, code: 'JOINT_ROUND_ID_REQUIRED' });
        if (action === 'status') {
          return json({
            ...service.status({ roundId, includeFinal: args?.include_final !== false }),
            local_machine_id: machineId,
          });
        }
        if (action === 'analyze') {
          const analysis = parseJson(args?.analysis_json, null);
          if (analysis.ok !== true || analysis.value === null)
            return json({ ok: false, code: 'JOINT_ANALYSIS_INVALID' });
          const steps = parseJson(args?.steps_json, null);
          const taskTree = parseJson(args?.task_tree_json, null);
          if (steps.ok !== true || taskTree.ok !== true) return json({ ok: false, code: 'JOINT_JSON_INVALID' });
          if (!Array.isArray(steps.value) && (taskTree.value === null || typeof taskTree.value !== 'object'))
            return json({ ok: false, code: 'JOINT_STEPS_INVALID' });
          const budget = parseJson(args?.budget_hint_json, null);
          if (budget.ok !== true) return json(budget);
          return json(
            service.analyze({
              roundId,
              analysis: analysis.value,
              steps: Array.isArray(steps.value) ? steps.value : null,
              task_tree: taskTree.value,
              tier: args?.tier ?? null,
              importance: args?.importance ?? null,
              merge_policy: args?.merge_policy ?? null,
              budget_hint: budget.value,
              judge_machine_id: args?.judge_machine_id ?? null,
              base_commit: args?.base_commit,
            }),
          );
        }
        if (action === 'sync_state') {
          return json(await service.publishRoundState({ roundId }));
        }
        if (action === 'mark_dispatched') {
          const evidence = parseJson(args?.dispatch_evidence_json, null);
          if (evidence.ok !== true) return json(evidence);
          return json(
            service.markDispatched({
              roundId,
              planSha256: String(args?.plan_sha256 ?? ''),
              dispatchEvidence: evidence.value,
            }),
          );
        }
        if (action === 'propose') {
          const sections = parseJson(args?.sections_json, null);
          if (sections.ok !== true) return json(sections);
          const verification = parseJson(args?.verification_json, null);
          if (verification.ok !== true) return json(verification);
          return json(
            await service.propose({
              roundId,
              text: args?.text,
              sections: sections.value,
              platform: args?.platform ?? null,
              state: args?.proposal_state ?? args?.gate_state ?? verification.value?.state ?? null,
              verification: verification.value,
            }),
          );
        }
        if (action === 'close_proposals') {
          const candidateStates = parseJson(args?.candidate_states_json, null);
          if (candidateStates.ok !== true) return json(candidateStates);
          return json(
            await service.closeProposals({
              roundId,
              force: args?.force === true,
              gate_state: args?.gate_state ?? null,
              candidate_states: candidateStates.value,
            }),
          );
        }
        if (action === 'score') {
          const scores = parseJson(args?.scores_json, null);
          if (scores.ok !== true || scores.value === null)
            return json({ ok: false, code: 'JOINT_SCORES_INVALID' });
          return json(await service.score({ roundId, scores: scores.value, stage: args?.stage === 'refine' ? 'refine' : 'initial' }));
        }
        if (action === 'tally') {
          const candidateStates = parseJson(args?.candidate_states_json, null);
          if (candidateStates.ok !== true) return json(candidateStates);
          return json(
            await service.tally({
              roundId,
              allow_partial: args?.allow_partial === true,
              gate_state: args?.gate_state ?? null,
              candidate_states: candidateStates.value,
              preferred_platform: args?.preferred_platform ?? null,
            }),
          );
        }
        if (action === 'refine') return json(await service.refine({ roundId }));
        if (action === 'refine_tally')
          return json(await service.refineTally({ roundId, allow_partial: args?.allow_partial === true }));
        if (action === 'finalize') {
          const analysis = parseJson(args?.analysis_json, null);
          if (analysis.ok !== true || analysis.value === null)
            return json({ ok: false, code: 'JOINT_ANALYSIS_INVALID' });
          const steps = parseJson(args?.steps_json, null);
          if (steps.ok !== true || !Array.isArray(steps.value))
            return json({ ok: false, code: 'JOINT_STEPS_INVALID' });
          return json(
            service.finalize({
              roundId,
              analysis: analysis.value,
              steps: steps.value,
              base_commit: args?.base_commit,
            }),
          );
        }
        if (action === 'report') {
          return json(
            await service.report({
              roundId,
              stepId: args?.step_id ?? null,
              status: args?.status ?? 'progress',
              percent: args?.percent ?? null,
              summary: args?.summary ?? null,
            }),
          );
        }
        if (action === 'tick') {
          return json(service.tick(roundId === null ? {} : { roundId }));
        }
        if (action === 'candidates') return json(service.candidates({ roundId }));
        if (action === 'closeout') {
          const checks = parseJson(args?.checks_json, null);
          if (checks.ok !== true || checks.value === null)
            return json({ ok: false, code: 'JOINT_CLOSEOUT_CHECKS_INVALID' });
          const rules = parseJson(args?.rules_json, []);
          const errors = parseJson(args?.errors_json, []);
          if (rules.ok !== true || !Array.isArray(rules.value))
            return json({ ok: false, code: 'JOINT_RULES_INVALID' });
          if (errors.ok !== true || !Array.isArray(errors.value))
            return json({ ok: false, code: 'JOINT_ERRORS_INVALID' });
          return json(
            service.closeout({
              roundId,
              checks: checks.value,
              retrospective: args?.retrospective ?? null,
              rules: rules.value,
              errors: errors.value,
            }),
          );
        }
        if (action === 'memory') {
          return json(
            await service.memory({ roundId, scope: String(args?.scope ?? 'individual'), text: args?.memory_text }),
          );
        }
        if (action === 'memory_list')
          return json({
            ok: true,
            ...service.readMemory({ limit: args?.limit ?? 100 }),
            local_machine_id: machineId,
          });
        if (action === 'audit')
          return json({
            ok: true,
            ...service.store.readAudit({ limit: args?.limit ?? 100 }),
            local_machine_id: machineId,
          });
        return json({ ok: false, code: 'JOINT_ACTION_INVALID', detail: { action } });
      },
      presentCall: () => ({ card: 'generic', title: 'joint round', kind: 'read', rawInput: {} }),
    }),
  );
}
