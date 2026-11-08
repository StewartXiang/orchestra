# dsh-orchestra

A DeepSeek Harness bundle that runs **Agent Orchestra** pipelines natively on
DSH subagents. The YAML DSL — agents, stages, dependencies, JSONPath data flow,
conditions, fan-out aggregation, dynamic `for_each`, bounded loops, review
gates, approvals, and Saga compensation — is parsed and executed in the Host,
and every stage is delegated to a fresh child agent through `ctx.subagents`.

No Temporal, no MCP endpoint per agent, no Python worker: the DSH session
itself is the execution engine.

## Install

```text
plugin_manager install_bundle /path/to/orchestra/dsh-plugin
```

The bundle contributes:

| Row | Package | Purpose |
|---|---|---|
| `orchestra` | `dsh-orchestra` | The `orchestra` tool, the `orchestra_questions` queue tool, and a system-prompt section |

Dependencies (`yaml`, `ajv`) are installed inside this directory; the plugin
imports nothing from the DSH installation so a profile install needs no peer
resolution.

## Use

Ask the model to run a pipeline, or call the tool directly:

```json
{
  "pipeline": "apiVersion: orchestra.io/v1\nkind: Pipeline\nmetadata: {name: hello, namespace: local}\nspec:\n  agents: {worker: {role: developer}}\n  pipeline:\n    stages:\n      - {name: plan, agent: worker, input: \"$.params.task\", output: \"$.plan\"}\n      - {name: build, agent: worker, dependsOn: [plan], input: \"$.plan\", output: \"$.code\"}\n",
  "params": {"task": "add a README"},
  "dryRun": true
}
```

`dryRun: true` validates the document and returns the plan (waves, stage kinds,
agent count) without spawning anything. A real run returns per-stage outcomes
and the bounded final state; the tool blocks until the pipeline settles, and
aborting the tool call cancels and disposes every running child.

## How the DSL maps onto DSH

| Orchestra concept | DSH runtime |
|---|---|
| `spec.agents.<name>` | Child agent identity + persona. `role`, `capabilities`, `tools` become prompt context; `provider` / `model` / `agentPreset` / `systemPrompt` are DSH extensions. Omitted model/provider inherit the calling session. |
| stage | One `ctx.subagents.startActivation` per attempt (`delivery: 'caller'`, owned by the tool call, disposed after settlement). |
| `input` / `output` | JSONPath over the run state `{params, <stage>: value}`; `output` defaults to `$.<stage>`. |
| `outputSchema` | Passed to the child as structured output, so the child submits through DSH's structured-result mechanism instead of prose. `$ref` (local `#/…` or `file.yaml#/Pointer`) is resolved first. |
| `prompt` | `{{ input }}`, `{{ stage }}`, `{{ params.* }}`, `{{ role }}`, `{{ agent }}`, `{{ tools }}` templates; the stage's input JSON and return contract are appended. |
| `dependsOn` | Dependency-ordered scheduling; independent stages run concurrently up to `maxConcurrency`. |
| `condition` | CEL subset evaluated against the state: comparisons, `and`/`or`/`not`, `in`, `size()`, `matches()`, `$.`-prefixed paths. False → `Skipped`, downstream continues unless `requireUpstream: true`. |
| `agents: [...]` | Fan-out with `all` / `any` / `first` / `merge` / `vote` / `quorum` (+ `quorumThreshold`). |
| `agentSelector` | Least-loaded deterministic match on role + capabilities. |
| `dynamic` | `for_each` expands the input list into per-item child runs rendered with `{{ item.* }}`; bounded by `maxParallel`, `maxItems`, `onItemFailure`, aggregated at `aggregateOutput`. |
| `loop` | Body stages run in order until `condition` is false or `maxIterations` is reached; `onMaxReached` decides fail vs continue. Body conditions/dependencies are owned by the loop. Bodies may fan out (`agents`) and may rewrite an earlier stage's output path — that is the sanctioned rework-by-rewrite pattern; the validator reports it as one advisory warning because loop bodies run sequentially. A rework-first body (`[rework, verify]`) keeps the final verified version authoritative. |
| `reviewGate` | Review child → route each `issue` by `owner` through `routing` → run `retest` stages → re-review, up to `maxIterations`. |
| `approval` | Three tiers: (1) the **main conversation decides first** — a `fork` judge inherits the root Session's completed turns and may `approve`/`reject`, otherwise `undecided`; (2) undecided gates enter a **per-Session question queue** and ask on the main agent's page (native question card, answered in order, new questions keep appending); (3) a delegated caller with no own answerer wakes the main agent with the question, answerable through the `orchestra_questions` tool. Waiting holds no concurrency slot, so unrelated stages and agents keep running; only the gate's dependents wait. Timeout and unavailability follow `onTimeout`. `approvals: "auto"` skips all of it. |
| `retry` / `timeouts.startToClose` | Per-attempt retries with fixed/linear/exponential backoff and a per-child deadline that aborts and disposes the child. |
| `onFailure` | `fail` (default) aborts the run; `continue` records the failure and lets dependents run; `compensate` also triggers compensation. |
| `spec.pipeline.compensation` | Reverse/parallel Saga actions, each a compensation child prompt; records every action's outcome. |
| `spec.parameters` | Declared defaults, enum/type checks, and `{{ params.* }}` validation. |

## Configuration

The bundle row's `config` (see `cordis.patch.yml`):

| Field | Default | Meaning |
|---|---|---|
| `toolName` | `orchestra` | Registered tool name. |
| `subagentProvider` | `spawn` | Registered subagent backend used for stages. |
| `maxConcurrency` | `4` | Concurrent child agents per run. |
| `maxTotalAgents` | `64` | Child launches allowed per run. A three-round review/test loop can launch roughly 40–50 children; raise this when a pipeline adds more loop bodies or higher caps. |
| `maxStages` | `128` | Executable main-DAG stages allowed per run. |
| `stageTimeoutMs` | `1800000` | Default per-child deadline (30 minutes, matching Orchestra's documented default). |
| `maxAttempts` | `3` | Default retry attempts when a stage has no `retry`. |
| `backoffInitialMs` / `backoffMaxMs` / `backoffCoefficient` | `2000` / `60000` / `2` | Default retry backoff. |
| `maxInputChars` | `12000` | Cap on input JSON placed in one stage prompt. |
| `maxStateChars` | `60000` | Cap on the state returned by the tool (larger states are summarized per key). |
| `approvals` | `ask` | `ask` runs the judge + question queue; `auto` approves gates unattended. |
| `approvalTimeoutMs` | `3600000` | Default approval wait when the stage omits `timeout`. |
| `approvalJudge` | `main` | `main` asks the main conversation to decide a gate first; `off` skips straight to the question queue. |
| `judgeProvider` | `fork` | Subagent backend for the judge: `fork` inherits the root Session's completed turns (falls back to `spawn`). |
| `judgeTimeoutMs` | `60000` | Judge deadline; a timeout or failure counts as `undecided`. |
| `maxQueuedQuestions` | `16` | Unanswered approval questions allowed per Session before new gates fail. |

## What is intentionally not carried over

This is a DSH-native runtime, not the Temporal engine:

- **No durable replay or event history.** A run lives in the tool call; a Host
  restart loses it. Child sessions remain inspectable in DSH.
- **No Temporal features**: signals/updates, pause/resume, `continue_as_new`,
  schedules, task queues, heartbeats, idempotency keys.
- **No agent probes or resource quotas** (`startupProbe`, `resources`,
  `maxConcurrency` on an agent are accepted and reported as advisories).
- **No artifact collection or stage cache**; values stay in the run state.
- **No `childWorkflow`**; validation rejects it with a pointer to inline stages.
- **No MCP endpoints per agent**: `mcpEndpoint` is ignored because each stage is
  a native DSH child.
- **Adapters**: the original MCP/`submit_result` tool-call extraction is
  replaced by DSH's structured output; text outputs fall back to parsing the
  first JSON object/array from the child's final message.

## Schema provenance

`schema/pipeline.schema.json` is a vendored copy of the repository's
`schema/pipeline.schema.json`, extended only on `AgentSpec` with the DSH fields
`provider`, `agentPreset`, and `systemPrompt`. Keep the upstream copy in sync;
`test/validate.test.js` re-validates every `examples/*.pipeline.yaml`.

## Development

```bash
npm install --omit=dev          # yaml + ajv
node --test test/*.test.js      # 27 unit tests, no model calls
```

Layout:

```
index.js              config, tool definition, renderers
src/parse.js          YAML → document
src/validate.js       JSON Schema + DAG/agent/data-flow/condition checks
src/schema.js         $ref resolution, subagent-safe schema subset, JSON extraction
src/dag.js            Kahn order and waves
src/jsonpath.js       JSONPath subset and state writes
src/expr.js           condition interpreter (no eval)
src/template.js       {{ }} rendering and filters
src/prompt.js         stage prompt composition
src/child.js          one activation attempt, limits, retries, timeout
src/runtime.js        scheduler, stage kinds, approvals, compensation, result
```

## Approval questions

Approval stages never start by bothering a human. The main conversation gets
first refusal through a judge child, and only an `undecided` verdict produces a
question. Questions are serialized per Session and answerable in two ways:

- the native question card on the main agent's page (Approve / Reject), or
- the `orchestra_questions` tool:

```json
{"action": "list"}
{"action": "answer", "id": "1a2b3c4d", "decision": "approve", "reason": "already authorized"}
```

The queue is in memory and belongs to the running Host; a restart clears it and
the affected gates settle through `onTimeout`. The judge inherits only
**completed** turns (DSH fork semantics), so an approval requested by the very
instruction that started the pipeline normally reaches the human.

## Examples

- [`examples/minimal.pipeline.yaml`](examples/minimal.pipeline.yaml) — two dependent stages with structured output.
- [`examples/dynamic-fanout.pipeline.yaml`](examples/dynamic-fanout.pipeline.yaml) — `for_each` expansion feeding a merge fan-out.
