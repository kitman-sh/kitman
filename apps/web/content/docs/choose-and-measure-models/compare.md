---
title: Compare
description: Measure models with Signals, run A/A and replay, paired, or shadow Experiments, read anytime-valid verdicts, and review Proposals.
---

# Compare

Before switching an Agent to a different model, effort, skill, or instruction section, measure whether the change helps. Kitman records typed **Signals**, runs isolated **Experiments** (`replay`, `paired`, or `shadow`), computes anytime-valid confidence sequences over settled root-Run clusters, and opens a **Proposal** for a person to approve when one challenger arm qualifies.

This page covers Signals and `signals.query`, Experiment designs and lifecycles, side attempts and yielding, replay qualification, the A/A noise floor, betting confidence sequences and Bonferroni splitting, choosing an Experiment's error rate, verdicts and Proposals, shadow-first Classifier stages, and a worked GPT-6.3 Astra vs GPT-6.2 Sol example on Review seats.

For Model Profiles and unconditional rules, see [Override](/docs/choose-and-measure-models/override). For Facts, static Classifiers, and conditional Agent Rules, see [Route](/docs/choose-and-measure-models/route). For Classifier model stages and corrections, see [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags). For Choice Records, Review finding fates, and Agent performance reports, see [See](/docs/choose-and-measure-models/see).

## What is shipped today

This page documents what runs on Kitman today:

- Experiment designs for model comparison: `replay`, `paired`, and `shadow`.
- Token usage Signals (`tokens.input`, `tokens.output`, `tokens.cache`), latency (`latency.ms`), availability (`served`, `failed.reason`, `holds.hit`, `attempts.to_serve`), quality (`finding_fates`), and agreement (`classifier.agreement`).
- Tokens measure usage, not dollar price. Never treat token counts as dollar spend. For live-traffic `split` and `canary` Experiments, guardrails, vetoes, Runner quota views, the model price catalogue, `price.usd` verdicts, and Budgets as Facts, see [Roll out](/docs/choose-and-measure-models/roll-out). The `bandit` design name exists in the schema for `neighbourExamples` and `similar()` retrieval-mode trials only.
- Training-data consent still gates every layer. No Experiment arm routes to a provider that trains on sent data until a Workspace admin accepts it in the Workspace Model Routing Policy.

## Signals and `signals.query`

A **Signal** is a typed measurement attached to an `attempt`, `step`, `run`, `task`, or `impression` once its value is known. A Signal is not a Run Outcome (the typed result a Run must prove).

Signals form linear chains using `supersedes`. Queries always read only the active, unsuperseded head for each `(subject, name, key)`.

| Subject kind | Signal names                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `attempt`    | `tokens.input`, `tokens.output`, `tokens.cache`, `latency.ms`, `served`, `failed.reason`, `holds.hit`, `finding.fate`, `finding.raised` |
| `step`       | `attempts.to_serve`, `served`                                                                                                           |
| `run`        | `rounds.to_green`, `ci.result`, `alignment.verdict`, `cr.merged`, `cr.reverted`                                                         |
| `task`       | `cr.merged`, `cr.reverted`, `rework`, `classifier.agreement`, `similar.suggestion_decision`                                             |
| `impression` | `similar.click`                                                                                                                         |

`failed.reason` classifies a failure summary into `out_of_quota`, `rate_limited`, `login_refused`, `failed_to_start`, `harness_error`, `timed_out`, `other`, or `unknown`.

### Signal attribution

Each Signal carries structured attribution where its source needs it:

- **`classifier.agreement`** records `{ kind: "classifier.agreement", classifierId, classifierName, revision, stage, mode?, model?, inputHash?, correctionId, experimentId?, arm? }`. Its chain key is `(classifierId, stage)`, so a later human correction supersedes the earlier head for that Task and stage while keeping the exact `correctionId` in attribution.
- **`similar`** (`similar.click` and `similar.suggestion_decision`) records `{ kind: "similar", callSite, impressionId?, unitKind?, unitId?, experimentId?, arm?, assignedMode?, servedMode?, lexicalReason? }`.
- Attempt-level Signals join back to the StepAttempt's Choice Record to resolve `harness`, `model`, `effort`, `profile`, `agent`, `arm`, and `loop`.

### Query Signals

Query active Signals from the CLI (`kitman signals`), over HTTP (`GET /v1/workspaces/:workspaceId/signals`), or through MCP (`signals.query`).

```sh
kitman signals tokens.input latency.ms --agent reviewer --since 2026-12-01 --by harness,model
kitman signals finding.fate --agent reviewer --exact --loop build --team platform --since 2026-12-01T00:00:00Z --until 2026-12-31T23:59:59Z --by model --json
```

Supported grouping dimensions (`--by`) are `harness`, `model`, `effort`, `profile`, `agent`, `arm`, `loop`, `classifier`, `revision`, `stage`, and `mode`.

Run, Task, and Impression Signals (`rounds.to_green`, `ci.result`, `alignment.verdict`, `cr.merged`, `cr.reverted`, `rework`, `classifier.agreement`, `similar.suggestion_decision`, and `similar.click`) can't be grouped by attempt-only dimensions (`harness`, `model`, `effort`, or `profile`). Requesting one returns `invalid_grouping`.

Each returned group includes `key`, `signal`, `count`, and `unknown`, plus `sum`, `mean`, `median`, and `p90` for numeric Signals, or `counts` by value for boolean and enum Signals. On an Agent's **Report** tab (`/loops/-/agents/<agentId>?tab=report`), Kitman displays `signals.query` charts beside the Agent report table.

## Experiment designs, lifecycle, units, and overlap

An **Experiment** compares two or more arms on the Steps its `match` selects. One arm is named `baseline`; the others are challengers. Every arm uses the same patch kind (`agent_rule` fields such as Model Profiles, inline choices, effort, skills, or instruction sections; `classifier` patches; or `similar` retrieval modes).

### Designs

| Design   | How it runs                                                                                                                  | Live Step effect                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `replay` | Draws a historical sample (`sample: { since, until?, limit }`) of completed Steps and runs every arm on each stored input.   | None. Runs only isolated side attempts.                          |
| `paired` | Matches live Steps as they claim and queues every arm (including `baseline`) as an isolated side attempt on the same commit. | None. The live attempt is recorded with `role: "live_not_arm"`.  |
| `shadow` | Matches live Steps as they claim, treats the live attempt as `baseline`, and queues only challenger arms as side attempts.   | None. The live attempt is recorded with `role: "baseline_live"`. |

When `match` evaluates in selection order, an Experiment sits at layer 4 (after the Kit baseline, Workspace Agent Rules, and Team Agent Rules, and before any explicit Run override). In `paired` and `shadow`, the live attempt's chosen model is never changed.

### Lifecycle

Every Experiment change writes an immutable revision (`created`, `updated`, `started`, `stopped`, `concluded`, or `deleted`).

The following diagram shows the Experiment lifecycle from draft creation through conclusion and Proposal review:

```mermaid
flowchart LR
  Draft["draft (editable, deletable)"] -->|"start (locks Owner, checks overlap & A/A, pins Profiles)"| Running["running"]
  Running -->|"manual stop"| Stopped["stopped"]
  Running -->|"auto-stop (all_decided or sample_exhausted)"| Concluded["concluded"]
  Concluded -->|"1 qualifying arm, not A/A"| Proposal["Proposal (pending human approval)"]
  Draft -->|"delete"| Deleted["deleted (history kept)"]
```

- **`draft`:** you can edit or delete the Experiment. Starting pins every referenced Model Profile to its current revision onto each arm so later Profile edits don't change a running Experiment.
- **`running`:** editing and deleting are refused. Side attempts run until you stop the Experiment or auto-stop concludes it.
- **`stopped`:** cancels queued and running side attempts and marks open pair elements `incomplete`.
- **`concluded`:** reached automatically by `stop: "auto"` with `concludedReason` set to `all_decided` or `sample_exhausted`.

### Units

Choose a `unit` from `step`, `run`, `task`, or `person`. Once assigned, a unit keeps its arm (`ExperimentAssignment` stores the unit key and pinned Profile revisions). Experiments patching `similar()` retrieval mode accept only `person` or `task`.

### Overlap rule

Kitman serializes Experiment lifecycle mutations under a per-Owner advisory lock (`(workspaceId, teamId ?? "")`).

- Starting an Experiment whose `match` overlaps another running Experiment of the **same Owner** is refused with `409 experiment_overlap`.
- Two matches overlap unless their `agent`, `role`, or `loop` keys are disjoint. Fact predicates (`match.facts`) always count as overlapping.
- Between a Team and its Workspace, overlap is allowed. The Team's running Experiment takes precedence.

## Side attempts and yielding

Every arm run for `replay`, `paired`, or `shadow` executes as an isolated **side attempt** (`experiment/<experimentId>/<sideAttemptId>`).

- **Read-only grant:** side attempts carry `kitmanGrant: "read_only_output"`, `allowPush: false`, and `allowChangeRequest: false`. If the matched Step uses `checkout: "write"`, `discardWriteCheckout` is `true` so nothing reaches the Run's branch.
- **Isolated outputs and tokens:** Outputs and reported tokens are written to `experiment_side_attempts`, never to the Run or its main StepAttempt.
- **No interruptions:** side attempts launch with `questions: "refuse"` and `steers: "leave"`.

Side attempts always give way to live work. When a Runner replica has no free slot in its pool and live work is waiting for that Runner, Kitman cancels the running side attempt:

- Its status becomes `yielded` with `overhead: true` and reason `It gave its Runner slot to waiting live work`.
- Its reported tokens stay recorded as Experiment overhead and never count in a pair or verdict.
- Unless the Experiment has stopped or concluded, Kitman queues a replacement side attempt with `attemptNumber + 1` and `yieldedFromAttemptId` pointing to the yielded row.

## What replays qualify

A `replay` Experiment requires an explicit `sample` object with `since` (ISO timestamp), optional `until` (ISO timestamp at or after `since`), and `limit` (integer `>= 1`). There is no default `limit`.

Kitman checks qualification and read authorization (`canExperimentOwnerReadRunIn` and the caller's `TeamReader`, including private Teams, Missions, and Visions) **both** when drawing the sample **and** again before enqueuing each arm's side attempt. A pinned commit SHA must be a full 40-hex SHA (`attempt.baseRevision`, else `run.headRevision`); moving refs like `origin/main` don't qualify.

Skipped Replay attempts are recorded with one of these reasons:

| Reason             | Meaning                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------- |
| `no_record`        | The recorded attempt has no Choice Record.                                                  |
| `no_output`        | The recorded attempt has neither `submittedOutputJson` nor `outputJson`.                    |
| `no_launch`        | Stored launch prompt, `outputSchema`, or ContextPack is missing.                            |
| `no_pinned_head`   | Neither `attempt.baseRevision` nor `run.headRevision` is a full 40-hex commit SHA.          |
| `kit_version_gone` | The Run's pinned Kit version or setup bundle is no longer available.                        |
| `not_readable`     | The Experiment's Owner or caller can't read the Run (for example, a private Team or scope). |
| `repo_gone`        | The effective RepoBinding is missing or no longer active.                                   |
| `commit_gone`      | The forge commit-reachability check reported that the pinned commit is unreachable.         |

For `paired` and `shadow` Experiments, pair-element skips use the same reasons except `no_record` and `no_output`, plus `arm_unavailable` (when the live attempt in a `shadow` Experiment fell back from its first choice to another choice).

## The A/A floor

Before comparing quality (`measure.quality: "finding_fates"`) between two different models, run an **A/A Experiment** where every arm applies the exact same `set` patch (for example, two arms both pinned to `sol`).

- If you try to start a quality A/B Experiment without a prior concluded A/A Experiment in the same Owner on the same canonical `match` and baseline arm `set`, Kitman refuses with `409 experiment_aa_required`.
- When an A/A Experiment with `measure.quality` concludes, Kitman computes its **A/A noise floor**: the one-sided upper bound of the betting confidence sequence for the mean of `|q|` over the A/A's settled root-Run clusters, at the A/A Experiment's own `errorRate`.
- Kitman persists `aaFloor`, `aaExperimentId`, and `aaErrorRate` on the A/B Experiment when it starts, and displays them beside every quality verdict.

The A/A floor captures how much Review finding disagreement happens even when the same model reviews the same code twice. That noise floor unlocks the `not_worse` verdict for quality measures: when `interval.low >= -floor` (and the interval isn't strictly `better` or `worse`), quality is judged `not_worse` rather than staying inconclusive.

## Statistical method

Kitman computes sequential, anytime-valid **betting confidence sequences** (the hedged capital process of Waudby-Smith and Ramdas) in log-space, with predictable plug-in bets truncated at `lambda <= 0.5`, prior mean `1/2`, and prior variance `1/4`, inverted by bisection to tolerance `1e-4`. Because the sequence is anytime-valid, checking verdicts early doesn't inflate the false-positive rate.

### Root-Run clusters

Observations are grouped by **root-Run cluster** (following `parentRunId`, or else `continuesRunId`, up to 100 hops) and ordered by settled timestamp, then root Run ID. While an Experiment is `running`, only settled (terminal root Run) clusters enter the sequence. Once `stopped` or `concluded`, all complete clusters are included.

### Measure statistics and fallback handling

| Measure                                                                    | Kind         | Direction          | Null point | Intention-to-treat (ITT) | Per-cluster statistic                                                         |
| -------------------------------------------------------------------------- | ------------ | ------------------ | ---------- | ------------------------ | ----------------------------------------------------------------------------- |
| `finding_fates`                                                            | `quality`    | `higher_is_better` | `0`        | No                       | McNemar contrast `q = (found_B - found_A) / union` in `[-1, 1]`               |
| `served`                                                                   | `difference` | `higher_is_better` | `0`        | Yes                      | `mean_B - mean_A` in `[-1, 1]`                                                |
| `classifier.agreement`                                                     | `difference` | `higher_is_better` | `0`        | Yes                      | Per-Task net score `correct_B - correct_A - (wrong_B - wrong_A)` in `[-1, 1]` |
| `tokens.input`, `tokens.output`, `tokens.cache`, `latency.ms`, `holds.hit` | `sign`       | `lower_is_better`  | `0.5`      | No                       | `1` if challenger mean `<` baseline mean, `0.5` on a tie, `0` if higher       |
| `attempts.to_serve`                                                        | `sign`       | `lower_is_better`  | `0.5`      | Yes                      | `1` if challenger mean `<` baseline mean, `0.5` on a tie, `0` if higher       |

For **non-ITT** measures, pairs where either arm fell back or didn't complete on its assigned choice are excluded and counted under `excluded` (`incomplete`, `armUnavailable`, `skipped`, `missingData`, and `total`). For **ITT** measures (`served`, `attempts.to_serve`, and `classifier.agreement`), fallbacks count against the assigned arm.

### Bonferroni split and auto-stop

Each Experiment splits its `errorRate` across all measures and challenger arms using Bonferroni:

```text
perInterval = errorRate / (m * k)
```

- `m` is the number of signals in `measure.signals`, plus `1` if `measure.quality` is set.
- `k` is `max(0, arms.length - 1)`, the number of challengers.

For example, an Experiment with `errorRate: 0.05`, three signals plus `finding_fates` (`m = 4`), and one challenger (`k = 1`) evaluates each confidence sequence at `perInterval = 0.05 / 4 = 0.0125`.

Auto-stop (`stop: "auto"`) concludes a running Experiment in two ways:

- **`all_decided`:** every measure of every challenger has a verdict other than `no_difference_shown_yet`.
- **`sample_exhausted`:** for a `replay` Experiment, once the sample is drawn and no non-overhead side attempt remains `queued` or `running`.

## Choosing an Experiment's error rate

Every Experiment stores an explicit `errorRate` strictly between `0` and `1`. When you omit it, Kitman stores `0.05` (5%). Override it with `--error-rate <r>` in the CLI, `errorRate` in JSON or API calls, the **Error rate** input in the Experiment editor modal, or `agreementErrorRate` on a shadow Classifier model stage.

Wherever you set an error rate, Kitman displays the tradeoff:

> A lower rate needs more clusters before any verdict, and a higher rate makes it more likely that a verdict, and the Proposal it opens, is noise.

Your chosen `errorRate` controls:

- Each measure's confidence sequence through the Bonferroni split `errorRate / (m * k)`.
- Auto-stop, because `all_decided` fires once every interval crosses its decision boundary at `perInterval`.
- For A/A Experiments, the one-sided noise floor calculation (stored and shown as `aaErrorRate` alongside `aaFloor`).

## Why quality is slow at small volume

Token usage, latency, holds/quota (`holds.hit`), and `served` verdicts usually settle quickly because every completed pair yields a clear directional comparison.

`finding_fates` moves more slowly at small volume for three reasons:

1. **Cluster-level unit:** McNemar contrasts aggregate across settled root-Run clusters, not individual findings or attempts. Clusters where neither arm found any reference finding (`union === 0`) drop out as `missingData`.
2. **Noise and spread:** each contrast `q = (found_B - found_A) / union` lies in `[-1, 1]` and moves only when the two arms disagree on which findings they raise.
3. **Multiple-testing budget and A/A floor:** dividing `errorRate` by `m * k` widens each interval, and proving `not_worse` requires the lower bound to clear `-aaFloor` measured from your A/A run.

At small volume, treat `finding_fates` as a guardrail that catches regressions while fast Signals (`tokens.*`, `latency.ms`, `holds.hit`, `served`) drive early decisions.

## Verdicts and Proposals

Each `(challenger, measure)` pair carries one of four verdicts:

| Verdict                   | Condition                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| `better`                  | `interval.low > nullPoint` (`0.5` for `sign`, `0` for `difference` and `quality`).                |
| `worse`                   | `interval.high < nullPoint`.                                                                      |
| `not_worse`               | `quality` only: neither `better` nor `worse`, and `interval.low >= -aaFloor`.                     |
| `no_difference_shown_yet` | Zero clusters, or the interval still crosses `nullPoint` (and falls below `-aaFloor` if quality). |

### When a challenger qualifies

A challenger arm qualifies if and only if:

- At least one measure is `better`.
- Every `quality` measure is `better` or `not_worse` (never `no_difference_shown_yet`).
- No measure is `worse`.

### When a Proposal opens (and when none does)

On conclusion, Kitman evaluates qualifying arms under an idempotent per-Experiment lock and records `proposalOutcome`:

| `proposalOutcome`      | What happens                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| `proposed`             | Exactly one challenger qualifies (and it isn't an A/A Experiment). Kitman opens one Proposal.     |
| `aa_experiment`        | No Proposal opens. A/A Experiments only measure the noise floor.                                  |
| `none_qualifies`       | No Proposal opens. No challenger met all qualification criteria.                                  |
| `several_arms_qualify` | No Proposal opens (`several arms qualify`). Pick one qualifying arm and open a Proposal manually. |

Kitman chooses the Proposal target automatically:

- **`classifier`:** for a Classifier shadow agreement Experiment, proposing to set the model stage to `live`.
- **`model_profile`:** when the baseline and challenger differ in exactly one named Model Profile candidate.
- **`agent_rule`:** otherwise, updating the active Agent Rule with the same canonical match or proposing a new one.

You can also open a Proposal by hand for any challenger arm via `kitman experiment propose <e> --arm <arm>`, `POST /v1/workspaces/:workspaceId/experiments/:id/propose`, `experiments.propose`, or the **Propose \<arm\>** button on the Experiment detail page. If the arm doesn't qualify, the Proposal still opens with title prefix `[Does not qualify]` and lists every disqualifying measure and reason in the body.

`model_profile`, `agent_rule`, and `classifier` Proposals go through `personDeciding`. It accepts a Workspace owner or admin directly (`actorType: 'human'`) or that person's own signed-in agent (`delegated_agent` with `credentialType: 'agent_auth'` and `inStep !== true`) passing `personsWords`. It refuses autonomous agents and Steps, and converse sessions can't decide Proposals because Proposal decisions aren't in their grant list. Every Experiment Proposal uses approval policy `require_workspace_owner_or_admin` with `autonomousAgentApprovalAllowed: false` and `deniedViolationCodes: ["autonomous_self_approval"]`. Applying checks `baseRevision`—refusing with `409 proposal_target_stale` if the target changed or was deleted. Nothing promotes itself.

## Shadow-first Classifier stages

When you add a model stage to a Classifier or change its declared `inputs`, Kitman defaults its `mode` to `shadow` and automatically starts a `design: "shadow"`, `unit: "task"` agreement Experiment measuring `classifier.agreement`:

- The **baseline** arm pins the latest non-deleted Classifier revision without a model stage (or `0` if the Classifier was created directly with a shadow model stage).
- The **challenger** arm pins the new revision.
- Each Task with a human correction contributes the net score `correct_challenger - correct_baseline - (wrong_challenger - wrong_baseline)` in `[-1, 1]`.
- The default `agreementErrorRate` is `0.05`. Set a different value in the Classifier JSON (`stages[].agreementErrorRate`) or in the Classifier editor modal's **Agreement error rate** field. Changing `agreementErrorRate` on a `shadow` stage stops its running agreement Experiment and starts a new one.

Explicitly setting `mode: "live"` when adding a model stage, changing its `inputs`, or transitioning an existing `shadow` stage directly to `live` (even with unchanged inputs) skips the shadow period. The **save response** returns `shadowSkipped: true` and `shadowSkippedNotice` (neither field is persisted on `classifiers` or `classifier_revisions`):

> Setting mode to live skips the shadow period and its agreement Experiment.

When the agreement Experiment concludes and qualifies, it opens a `classifier` Proposal to switch the model stage from `shadow` to `live`. See [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags) for details on model-stage inputs, budgets, caching, and corrections.

## Worked example: GPT-6.3 Astra vs GPT-6.2 Sol on Review seats

This walkthrough compares `astra` (GPT-6.3 Astra) against `sol` (GPT-6.2 Sol) on Review seats using an A/A run followed by a `replay` A/B Experiment.

### Step 1: Set the Sol and Astra profiles

Confirm both profiles exist in your Workspace (or add `--team <team>` for a Team):

```sh
kitman profile set sol --harness codex --model gpt-6.2-sol
kitman profile set astra --harness codex --model gpt-6.3-astra
```

### Step 2: Run the A/A Experiment first

Save `reviewer-aa.json` with two arms that both resolve to `sol`, the same `match`, and an explicit replay `sample`:

```json
{
  "name": "Reviewer A/A noise floor (sol)",
  "match": { "agent": "reviewer", "role": "reviewer" },
  "arms": [
    { "name": "sol-a", "set": { "candidates": ["sol"] } },
    { "name": "sol-b", "set": { "candidates": ["sol"] } }
  ],
  "baseline": "sol-a",
  "design": "replay",
  "sample": {
    "since": "2026-12-01T00:00:00Z",
    "until": "2026-12-15T23:59:59Z",
    "limit": 40
  },
  "unit": "run",
  "measure": {
    "signals": ["latency.ms", "tokens.input", "holds.hit"],
    "quality": "finding_fates"
  }
}
```

Create and start the A/A Experiment (using `--error-rate 0.05` explicitly, or omitting it for the `0.05` default):

```sh
kitman experiment create --file reviewer-aa.json --error-rate 0.05
kitman experiment start <aa-id>
kitman experiment show <aa-id>
```

Wait until the A/A Experiment reaches `concluded`. The text output shows `aaFloor`, `aaErrorRate=0.05`, and `perInterval=0.0125` (`0.05 / (4 * 1)`), with no `proposal:` line. Run `kitman experiment show <aa-id> --json` to confirm `proposalOutcome` is `aa_experiment`.

### Step 3: Why you can't skip the A/A

If you try to start a quality A/B Experiment before that A/A concludes, Kitman refuses with `409 experiment_aa_required` (`Cannot start quality A/B Experiment ... until an A/A Experiment on the same match and baseline arm has concluded.`). The web UI highlights this under **A/A Experiment required first**.

### Step 4: Create and run the replay A/B Experiment

Save `reviewer-astra-vs-sol.json` with the exact same `match` and baseline arm `set`:

```json
{
  "name": "Reviewer GPT-6.3 Astra vs GPT-6.2 Sol",
  "match": { "agent": "reviewer", "role": "reviewer" },
  "arms": [
    { "name": "sol", "set": { "candidates": ["sol"] } },
    { "name": "astra", "set": { "candidates": ["astra"] } }
  ],
  "baseline": "sol",
  "design": "replay",
  "sample": {
    "since": "2026-12-01T00:00:00Z",
    "until": "2026-12-15T23:59:59Z",
    "limit": 40
  },
  "unit": "run",
  "measure": {
    "signals": ["latency.ms", "tokens.input", "holds.hit"],
    "quality": "finding_fates"
  }
}
```

Create, start, and monitor the A/B Experiment:

```sh
kitman experiment create --file reviewer-astra-vs-sol.json --error-rate 0.05
kitman experiment start <ab-id>
kitman experiment show <ab-id>
kitman experiment history <ab-id>
```

In `kitman experiment show <ab-id>`, check:

- `perInterval=0.0125` (Bonferroni split across 4 measures and 1 challenger).
- `aaFloor` and `aaErrorRate=0.05` copied from `<aa-id>`.
- Each measure's verdict, interval, cluster count `n`, and `excluded` counts (`incomplete`, `arm_unavailable`, `skipped`, `missing`, where `skipped` is the total). Remember: `tokens.input` reports token usage, not dollar price.
- The `proposal:` line, which text output prints only for `several_arms_qualify` (with the qualifying arms) or when a `proposalId` exists.

The text output doesn't include per-arm replay progress, per-reason skip counts, or `proposalOutcome`. Run `kitman experiment show <ab-id> --json` to inspect `replay.arms`, per-reason `replay.skips` (`no_record`, `no_output`, `no_launch`, `no_pinned_head`, `kit_version_gone`, `not_readable`, `repo_gone`, `commit_gone`), and `proposalOutcome`. You can also open `/loops/-/agents/experiments/<ab-id>` to view `replay.arms`, per-reason `replay.skips`, and any opened Proposal link.

### Step 5: Inspect Signals beside verdicts

To cross-check raw attempt measurements over the same period:

```sh
kitman signals tokens.input latency.ms holds.hit --agent reviewer --since 2026-12-01 --by harness,model,arm
```

### Step 6: Review and approve the Proposal

If `astra` is `better` on at least one measure (for example, `holds.hit` or `latency.ms`), `better` or `not_worse` on `finding_fates` (clearing `-aaFloor`), and `worse` on none, Kitman automatically opens a `model_profile` Proposal targeting `sol` once the Experiment concludes.

To open a Proposal manually instead (for example, when several arms qualify or after stopping early):

```sh
kitman experiment propose <ab-id> --arm astra
```

Open **Knowledge → Proposals** (`/knowledge?tab=proposals`) in the web app, inspect the field diff and cited evidence (verdicts, intervals, `n`, `aaFloor`, and `errorRate`), and approve or reject it as a Workspace owner or admin.

## Web, CLI, API, and MCP reference

### Web paths

- **Experiments tab:** `/loops/-/agents?tab=experiments` (click **New experiment**, **Edit**, **Start**, **Stop**, **Details**, or **Delete**).
- **Experiment detail page:** `/loops/-/agents/experiments/<id>` (shows **Arms**, **Progress & skips**, **Verdicts**, A/A floor, and **Propose \<arm\>**).
- **Proposals queue:** `/knowledge?tab=proposals` (approve or reject Experiment Proposals as a Workspace owner or admin).
- **Classifier model stage modal:** **Loops → Agents → Classifiers** (`/loops/-/agents?tab=classifiers`) — sets **Mode** (`shadow` by default) and **Agreement error rate** (`0.05` by default).

### Operations across surfaces

| Action           | CLI                                                               | HTTP endpoint                                                        | Code Mode operation   |
| ---------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------- |
| Query Signals    | `kitman signals <signal>... --since <time> [--by <dims>]`         | `GET /v1/workspaces/:workspaceId/signals?signal=<names>&since=<iso>` | `signals.query`       |
| List Experiments | `kitman experiment list [--team <team>]`                          | `GET /v1/workspaces/:workspaceId/experiments`                        | `experiments.list`    |
| Show Experiment  | `kitman experiment show <e> [--team <team>]`                      | `GET /v1/workspaces/:workspaceId/experiments/:id`                    | `experiments.show`    |
| Create draft     | `kitman experiment create --file <json> [--error-rate <r>]`       | `POST /v1/workspaces/:workspaceId/experiments`                       | `experiments.create`  |
| Update draft     | `kitman experiment update <e> [--file <json>] [--error-rate <r>]` | `PATCH /v1/workspaces/:workspaceId/experiments/:id`                  | `experiments.update`  |
| Delete draft     | `kitman experiment delete <e> [--team <team>]`                    | `DELETE /v1/workspaces/:workspaceId/experiments/:id`                 | `experiments.delete`  |
| Revision history | `kitman experiment history <e> [--team <team>]`                   | `GET /v1/workspaces/:workspaceId/experiments/:id/history`            | `experiments.history` |
| Start Experiment | `kitman experiment start <e> [--team <team>]`                     | `POST /v1/workspaces/:workspaceId/experiments/:id/start`             | `experiments.start`   |
| Stop Experiment  | `kitman experiment stop <e> [--team <team>]`                      | `POST /v1/workspaces/:workspaceId/experiments/:id/stop`              | `experiments.stop`    |
| Propose arm      | `kitman experiment propose <e> --arm <arm> [--team <team>]`       | `POST /v1/workspaces/:workspaceId/experiments/:id/propose`           | `experiments.propose` |

Team-scoped calls pass `teamId` in the query string (for `GET`/`DELETE`) or JSON body (for `POST`/`PATCH`).

## Related pages

- [Override](/docs/choose-and-measure-models/override): define Model Profiles, validate them against Runner model lists, and write unconditional Agent Rules.
- [Route](/docs/choose-and-measure-models/route): route Agents by typed Facts, planned file paths, diff stats, static Classifiers, and conditional Agent Rules.
- [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags): add Classifier model stages, excerpt budgets, visibility caching, privacy fences, `wait auto`, and corrections.
- [See](/docs/choose-and-measure-models/see): inspect Choice Records, **Why this model**, Review finding fates, and Agent performance reports.
- [Roll out](/docs/choose-and-measure-models/roll-out): run `split` and `canary` Experiments with guardrails and vetoes, view Runner quota estimates, override model prices for `price.usd` verdicts, and route on Budgets as Facts.
