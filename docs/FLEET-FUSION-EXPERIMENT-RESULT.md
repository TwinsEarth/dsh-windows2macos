# 融合稿 vs 取最优：离线预跑结果

> **合成实验，不是四机真实证据。** 评分者是确定性 synthetic judge，只看 section 标签和合成质量；本结果只用于验证 N/N+1 口径、统计管线和判定门，不能用来宣称产品增益。

## 运行

```bash
node scripts/fleet-fusion-experiment.mjs --tasks=30 --judges=4 --seed=fusion-p1 \
  --out=docs/FLEET-FUSION-EXPERIMENT-RESULT.json
```

- 30 个合成任务 × 4 个评分机器
- 每个任务 N=4 个原方案，N+1=5 个候选（原方案 + 1 份融合稿）
- 同一评分者对同一张 N+1 ballot 打分；`delta = score(融合稿) - max(score(原方案))`
- 先按任务平均评分者，再对任务做 10,000 次 paired bootstrap

## 主结果：手工质量门槛重组

| 指标 | 值 |
| --- | --- |
| mean delta | **-0.1121** |
| bootstrap 95% CI | **[-0.8795, 0.605]** |
| win rate | **53.3%**（16 胜 / 14 负） |
| verdict | **inconclusive** |
| gate | **未通过**（需要 CI 下界 > 0 且 win rate ≥ 60%） |

结论：按“只补不低于冠军平均质量的独有 section”的手工规则，融合稿没有表现出可测量的净增益。默认应继续取最优。

## 诊断：当前 all-unique-section 自动合并

| 指标 | 值 |
| --- | --- |
| mean delta | **-3.5597** |
| bootstrap 95% CI | **[-4.2615, -2.8632]** |
| win rate | **3.3%** |

当前 `tallyRound` 会把第二/第三名的所有独有 section 都补进来（本 fixture 每任务 3 段），其中包含低质量的 overview/execution 重复段，导致融合稿系统性变差。这是一个真实的设计风险：**“补全”不等于“增益”**，需要质量门槛或按 section 分数筛选，而不是按标题指纹全收。

## 对下一版的直接约束

1. **不要因为 3.8.2 已有 `supplements` 就把融合设为默认。** P-1 门未通过。
2. 若继续做融合，先把补全规则改成“质量/评分门槛 + 最多 K 段”，并用同一 N/N+1 口径复测；当前 all-unique 规则不能上线。
3. 真正决策必须用四机独立评分或人工评分 artifact 重跑；离线合成结果只能作为“门禁未通过”的早期证据。
4. 合并 CLI 未就绪前，手工重组必须保留 section 来源和评分，不能写成自由摘要。

## 复现边界

- fixture 中 P3/P4 故意复制冠军正文，用来验证“重复 section 不产生补充”；真实方案不会这么干净。
- synthetic judge 的 bias/noise 是固定参数，不代表真实评分者分布。
- 结果文件带 `synthetic_only: true` 和 `not_production_evidence: true`；任何引用都必须保留这两个标记。
