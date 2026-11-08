# issue-resolution 示例

从 issue 到测试的完整研发流程，演示 DSH 子 Agent 的**评审/验证自闭环**：方案评审、代码 review、测试三段都带问题回炉，最多 3 轮，仍不通过则整条流水线失败。

## 人员分工

| 角色 | 人员 | 职责 |
|---|---|---|
| a | 接口人 | 接收 issue、分析问题原因、汇总评审、放行/收口 |
| b | 解决方案设计师 | 解决方案；方案评审（开发角度）；方案回炉 |
| c | 算法设计师 | 算法方案；方案评审（开发角度）；算法回炉 |
| d | 开发工程师 | 方案评审（开发角度）、开发、代码回炉、测试回炉 |
| e | 测试设计师 | 方案评审（测试角度） |
| f | 测试工程师 | 方案评审（测试角度）、执行测试 |

## 流程

```text
intake(a) → solution(b) → algorithm(c)
  ┌ plan-loop
  │  revise-solution(b) → revise-algorithm(c)
  │  → review-plan-dev(b,c,d) ∥ review-plan-test(e,f) → plan-gate(a)
  └ plan_gate.approved == false 时继续，最多 3 轮
implement(d)
  ┌ code-loop
  │  fix-code(d) → review-code-b(b) ∥ review-code-c(c) → code-gate(a)
  └ code_gate.approved == false 时继续，最多 3 轮
  ┌ test-loop
  │  fix-test(d) → test(f)
  └ test.verdict != "pass" 时继续，最多 3 轮
closeout(a)
```

## 回炉语义

- 每轮**先回炉、再验证**：上一轮的阻塞项作为回炉阶段的输入，改完立刻重新评审/测试，所以最后通过验证的版本就是最终版本。
- 第一轮没有评审意见时，回炉阶段被要求原样返回、不改动。
- 达到 `maxIterations` 仍不通过：该 loop 失败，下游按 `requireUpstream` 级联跳过，整条流水线 Failed；最后一轮的 `plan_gate` / `code_gate` / `test` 证据保留在运行状态里。

## 运行

```json
// 先看计划
{"file": "examples/issue-resolution/issue-to-test.pipeline.yaml", "params": {"issue": "<issue 链接或内容>"}, "dryRun": true}
```

确认后去掉 `dryRun` 即可真实执行。可选参数 `acceptance` 传入验收标准。

## 说明

- 方案评审的测试角度由 **e + f** 并行评审（e 看可测性/用例/数据，f 看执行可行性）；若只想让 f 评，把 `review-plan-test` 改成 `agent: f-test-engineer`。
- 三个 loop 各有 2~3 个回炉阶段，最坏情况（都跑满 3 轮）约 47 个子 Agent，低于插件默认 `maxTotalAgents: 64`；加大迭代次数或往 body 加阶段时记得同步调大该配置。
- 所有 Agent 默认继承主会话的模型；需要分模型时给对应 agent 加 `provider` / `model`。
