---
title: See
description: Inspect Choice Records, Review finding fates, Agent performance reports, and the Agents pages.
---

# See

When an agent Step runs on a different model than expected, or fails more often on one Harness than another, you need facts from that attempt. Kitman records why each attempt picked its model, links Review findings back to the attempts that raised them, and aggregates performance per Agent family.

## Choice Records

A Choice Record is an immutable receipt stored on each agent StepAttempt. It freezes what Kitman resolved and chose, and never changes after the attempt finishes. The model that the Harness actually reported running stays on the StepAttempt itself (`launchJson.ranModel`), never inside the Choice Record.

Attempts that ran before Choice Records existed have no Choice Record (`record: null`).

A Choice Record (`version: 1`) holds three parts:

- `agent`: the resolved Agent's `id`, its `kit` and `kitVersion`, and `extendsChain`. The chain runs from the resolved Agent to its root Agent.
- `candidates`: the ordered launch candidates Kitman considered. Each candidate carries optional `harness`, `model`, and `effort`, plus a `source` object explaining where it came from.
- `claim`: added once a Runner claims the attempt. It holds `chosenIndex`, `chosen`, `skipped`, `runnerId`, and `claimedAt`.

Each candidate's `source.kind` identifies its origin:

| `source.kind`   | Meaning                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kit_agent`     | Declared by a Kit Agent. `fields` names which Agent in the chain set `harness`, `model`, and `effort`.                                            |
| `kit_fallback`  | Listed in a Kit Agent's `fallbacks` array, with its 0-based `index`.                                                                              |
| `model_routing` | Selected by dynamic model routing (`step-override`, `workspace-override`, `kit-pin`, `auto`, or `default`), with `role`, `domain`, and `posture`. |
| `run_override`  | Rewritten by a Run override (`run.triggerJson.metadata.{harness,model}Override`).                                                                 |
| `agent_rule`    | Declared inline by an unconditional Agent Rule, with its `ruleId` and `revision`.                                                                 |
| `profile`       | Expanded from a Model Profile referenced by an Agent Rule, with its `profileId` and `revision`.                                                   |
| `unknown`       | Placeholder for a future source kind that this decoder version does not recognize.                                                                |

In `claim.chosen`, Kitman records `harness` and optional `model` and `effort`. When a Harness ignores effort, `effortIgnored` is `true`. When the launched model ID differs from `model`, `launchedModelId` records the exact ID launched.

Each entry in `claim.skipped` names a candidate passed over before the chosen one, with its `reason` and an optional `until` timestamp when held:

| Reason            | Meaning                     |
| ----------------- | --------------------------- |
| `not_on_runner`   | Not on this Runner.         |
| `out_of_quota`    | Out of quota.               |
| `rate_limited`    | Rate limited.               |
| `login_refused`   | Login refused.              |
| `failed_to_start` | Failed to start.            |
| `harness_error`   | Stopped in its error state. |

## Explain why a model ran

Use `kitman run explain` in a terminal, `choices.explain` in the SDK or MCP, or `GET /v1/choices/:attemptId/explain` over HTTP to read an attempt's Choice Record in ordered sections.

```sh
kitman run explain <run>
kitman run explain <run> --step reviewer
kitman run explain <run> --json
```

`kitman run explain` fetches the Run's StepAttempts sorted by sequence and attempt number, then calls `choices.explain` for each matching attempt.

The API and SDK return `attemptId`, `runId`, `stepKey`, `agentId`, `record` (or `null`), optional `reportedModel`, and `explanation.sections`. If you cannot read the attempt's Run, the API returns not found.

Each section has an open `kind` string, a `title`, and `items` with `label` and optional `detail`:

- `launched` (**Launched**): the chosen Harness, model, and effort. It notes when the Harness ignored effort, when `launchedModelId` differed from `model`, and when `reportedModel` differed from `model`.
- `candidates` (**Candidates**): the numbered candidate list with human-readable provenance from each candidate's `source`.
- `rules_and_profiles` (**Rules and Profiles**): shown when Agent Rules or Model Profiles applied, listing their revisions, owner scope, applied fields, `when` predicates for conditional rules, and `candidatesDropped` or `skippedSkills` when applicable.
- `conditional_rules` (**Conditional rules**): shown when conditional rules were considered, listing each rule's match outcome, `when` predicate, and the Facts read.
- `classifiers` (**Classifiers**): shown when conditional rules evaluated static Classifiers, listing each Classifier revision, tags (or `unknown`), deciding stage, and reasons.
- `skipped` (**Skipped**): each skipped candidate with its reason and any hold expiry (`until`).
- `facts` (**Facts**): every Fact read by considered conditional rules, with values or `unknown` (and `<count> (paths hidden)` when path Facts are redacted without `ForgeContentAccess`).
- `no_record` (**No Choice Record**): shown for attempts that ran before Choice Records existed, including `reportedModel` when present.

Because `kind` is an open string, clients render unknown section kinds generically instead of failing when later versions add new ones.

## View "Why this model" on a Run

Open any agent Step in a Run page to see the collapsible **Why this model** section for the selected attempt. Its title shows the active attempt number (for example, `Attempt 2`).

The section starts collapsed. Opening it calls `GET /v1/choices/:attemptId/explain` on demand, and switching attempts fetches the newly selected attempt while discarding stale responses from earlier selections. Switching Runs or Steps collapses the section again.

If an attempt ran before Choice Records existed, the view explains that no Choice Record exists for that attempt. Otherwise it displays the **Launched**, **Candidates**, and **Skipped** sections returned by the API.

## Track Review finding fates

When a Review Run completes, Kitman indexes its findings into `review_findings` under a `reviewLineage`. The lineage is the `changeRequestId` when the review belongs to a ChangeRequest, or else the root continuation Run ID.

Each finding links to `raisedBy`: the IDs of the completed, accepted `StepAttempt` rows that delivered the finding's `seats`. Kitman matches seated or direct review step keys first, then falls back to `launchJson.role`. Attempts whose output was refused are excluded.

Each finding carries a `severity` (`blocker`, `major`, or `minor`), a `blocking` flag, a current `fate`, and an append-only `fateHistory` of `{ fate, at, source }` entries:

| Fate             | Open or settled | When it applies                                                                                    |
| ---------------- | --------------- | -------------------------------------------------------------------------------------------------- |
| `open`           | Open            | New in-scope findings start `open`, with `blocking` set to `true` for `blocker` and `major`.       |
| `changed`        | Open            | Follow-up review reports the finding changed.                                                      |
| `still_there`    | Open            | Follow-up review reports the finding still remains.                                                |
| `fixed`          | Settled         | Follow-up review reports the finding fixed.                                                        |
| `dismissed`      | Settled         | The finding was rebutted in the Run input and every verdict for it was accepted.                   |
| `out_of_scope`   | Settled         | New `outOfScopeFindings` start here with `blocking: false`, or an open finding moves out of scope. |
| `merged_unfixed` | Settled         | The ChangeRequest merged while the finding was still `open`, `changed`, or `still_there`.          |
| `abandoned`      | Settled         | The ChangeRequest closed unmerged while the finding was still `open`, `changed`, or `still_there`. |

Carried findings keep their original record and `raisedBy` attempts. Settled fates (`fixed`, `dismissed`, and `out_of_scope`) stay unchanged when a ChangeRequest merges or closes.

List findings from the CLI with `kitman finding list`, from the SDK or MCP with `findings.list`, or over HTTP with `GET /v1/findings`:

```sh
kitman finding list --run <run>
kitman finding list --change-request 128 --json
```

Pass exactly one of `--run` or `--change-request` (or `runId` / `changeRequestId` in the API, which also accepts `cursor` and `limit` up to `100`, defaulting to `50`). ChangeRequest queries return only findings whose originating Review Run you may read.

## Measure Agents with `kitman agent report`

Use `kitman agent report`, `agents.report`, or `GET /v1/workspaces/:workspaceId/agents/report` to measure how each Harness, model, and effort performed during a time period.

```sh
kitman agent report reviewer --since 2026-12-01 --by model
kitman agent report implementer --exact --loop build --team platform --since 2026-12-01T00:00:00Z --until 2026-12-31T23:59:59Z --by harness,model,effort --json
```

### Required period and Agent families

- `since` (`--since <time>`) is required. `until` (`--until <time>`) is optional and must be at or after `since`.
- Only attempts with Choice Records are included.
- Without `--exact`, passing an Agent ID matches its whole family: both `agent.id === <agent>` and any Agent whose `extendsChain` contains `<agent>`. For example, `implementer` includes `planned-implementer`.
- With `--exact`, only attempts where `agent.id === <agent>` match.
- `--by` accepts any comma-separated subset of `agent`, `harness`, `model`, and `effort`. The API and CLI default to all four; missing values group under `unknown`.

### Where attempts and Steps count

The report returns two arrays: `groups` for attempt metrics and `steps` for Step fallback metrics. They use different timestamps and grouping keys:

- **Attempts (`groups`)** are placed in the period by `claim.claimedAt` (falling back to `createdAt` when unclaimed) and grouped by the **chosen** (`claim.chosen`) Harness, model, and effort. They report `attempts`, `served`, `failed`, `failedByReason` (`out_of_quota`, `rate_limited`, `login_refused`, `failed_to_start`, `harness_error`, `timed_out`, `other`, or `unknown`), `tokens` (`input`, `output`, `cached`, `reported`, `unknown`), `latency` (`medianMs`, `p90Ms`, `reported`, `unknown`, measured from `claimedAt` to `completedAt` on completed attempts), `reportedModels`, and `findingFates` (counted once per finding per group across `raisedBy`).
- **Steps (`steps`)** are placed in the period by the **first** attempt's `createdAt` and grouped by the **first candidate** (`candidates[0]`) Harness, model, and effort. They report `steps`, `servedSteps`, `fallenBackSteps` (where the serving attempt had `chosenIndex > 0`), `fallbackUnknownSteps` (where the serving attempt had no `claim`), `fallbackRate`, `attemptsToServe` (`median`, `p90`, `mean`, `reported`), and `skipsByReason`.

When a Step starts on candidate 1 and falls back to candidate 2, it counts under candidate 1 in `steps`, while each attempt counts under its own chosen Harness, model, and effort in `groups`.

### Reported model diffs

`reportedModels` lists distinct, sorted `ranModel` values that were non-empty and differed from `claim.chosen.model`. When the reported model matches the chosen model, it doesn't appear in `reportedModels`.

## Use the Agents pages

In the web app, open **Loops → Agents** (`/loops/-/agents`) to inspect resolved Agents for the Workspace layer or a selected Team. The route uses `/-/` so it doesn't collide with a Loop named `agents`. It has seven tabs: **Agents** (`?tab=agents`, default), **Profiles** (`?tab=profiles`), **Classifiers** (`?tab=classifiers`), **Rules** (`?tab=rules`), **Experiments** (`?tab=experiments`), **Prices** (`?tab=prices`), and **Budgets** (`?tab=budgets`). See [Override](/docs/choose-and-measure-models/override) for Model Profiles and unconditional rules, [Route](/docs/choose-and-measure-models/route) for Classifiers and conditional rules, [Compare](/docs/choose-and-measure-models/compare) for Experiments, and [Roll out](/docs/choose-and-measure-models/roll-out) for Prices and Budgets.

Each row shows `Harness`, `Model`, `Effort`, and `Fallbacks`, plus `Extends` when set. Badges beside `Harness`, `Model`, `Effort`, and `Fallbacks` show the layer (`fieldLayers`) that supplied each value: `workspace` or `team`. `Extends` has no `fieldLayers` badge.

Select an Agent to open `/loops/-/agents/<agentId>`, which has two tabs:

- **Overview** (`?tab=overview`, default): displays `Extends` when set (with no `fieldLayers` badge), `Harness`, `Model`, `Effort`, and `Fallbacks` (with their `fieldLayers` badges), `Network`, `Sandbox` when set, `Web search` when blocked, the Loops and roles under **Used by**, **Instructions**, and the **Try it** dry-run panel.
- **Report** (`?tab=report`): shows the Agent family's performance table grouped by `harness`, `model`, and `effort`, including **Reported model diffs**, **Attempts**, **Tokens**, **Latency**, **Steps**, **Fallback**, **Attempts to serve**, **Skips**, and **Finding fates**.

The **Report** tab's period picker starts empty. **Since** is required, **Until** is optional, and Kitman does not request the report until you enter a valid start time. Invalid dates or an **Until** value earlier than **Since** show an **Invalid period** warning. Use **Clear** to reset both inputs.

## Antigravity Neon choices

The `antigravity` Harness (`agy`) normally passes `--model <model>` and `--effort <effort>`. Some Antigravity model IDs manage effort on their own or encode effort in the model name, and `agy` rejects passing `--effort` alongside them:

- `gemini-pro-orchestrator-neon` and `gemini-pro-orchestrator` omit `--effort` because Orchestrator takes its planner and executor effort from its settings.
- Effort-suffixed model IDs matching `/-(?:low|medium|high|xhigh)$/` — such as `gemini-4-neon-low`, `gemini-4-neon-medium`, `gemini-4-neon-high`, and `gemini-4-neon-xhigh` — omit `--effort`. `agy` 1.6.6 rejects combining them with `--effort` (for example, `--model gemini-4-neon-low` conflicts with `--effort=medium`).
- Unsuffixed `gemini-4-neon` keeps normal flag behavior: it passes `--model gemini-4-neon --effort <effort>` when effort is set, and `--model gemini-4-neon` alone when effort is omitted. Omitting the model omits `--model` but still passes `--effort <effort>` when effort is set; neither flag is passed only when both model and effort are omitted.

Unverified `gemini-4-neon` choices can still fail when a Runner claims a Step (as recorded in [ADR-0145](https://github.com/kitman-sh/kitman/blob/master/docs/adr/0145-choose-among-declared-choices-by-typed-rules-and-record-why.md) from December 2026 Run data). When that happens, check the attempt's Choice Record and `reportedModels` diffs in the Agent report to see what launched versus what ran.

## Related pages

- [Override](/docs/choose-and-measure-models/override): define Model Profiles and unconditional Agent Rules without changing a Kit.
- [Route](/docs/choose-and-measure-models/route): route Agents by typed Facts, static Classifiers, conditional Agent Rules, and `kitman agent resolve`.
- [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags): add Classifier model stages, visibility caching, privacy fences, `wait auto`, and human tag corrections.
- [Compare](/docs/choose-and-measure-models/compare): measure models with Signals, Experiments, anytime-valid verdicts, and Proposals.
- [Agents](/docs/teach/agents): extend Agents, set house rules, and declare fallbacks in a Kit.
- [Agents and effort](/docs/loop-operations#agents-and-effort): layer merging rules, fallback inheritance, and `kitman agent list`.
