---
title: Roll out
description: Run split and canary Experiments with guardrails and vetoes, inspect Runner quota windows and estimates, override model prices for price.usd verdicts, and route on Budgets as Facts.
---

# Roll out

Once a `replay`, `paired`, or `shadow` comparison looks promising, roll the change out carefully to live traffic. Kitman lets you run `split` and `canary` **Experiments** with person-written guardrails and automatic vetoes, inspect per-Runner **quota** holds and estimated reset windows, override the shipped **model price catalogue** for `price.usd` Signals and dollar verdicts, and define revisioned **Budgets** as `budget.<name>.*` Facts for Agent Rules.

This page covers live traffic roll-outs, within-step pairing, guardrail vetoes, the quota view, model prices and `price.usd` verdicts, and Budgets across web, CLI, API, and MCP.

For Model Profiles and unconditional rules, see [Override](/docs/choose-and-measure-models/override). For Facts, static Classifiers, and conditional Agent Rules, see [Route](/docs/choose-and-measure-models/route). For Classifier model stages and corrections, see [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags). For Choice Records, Review finding fates, and Agent performance reports, see [See](/docs/choose-and-measure-models/see). For A/A runs, `replay`/`paired`/`shadow` Experiments, betting confidence sequences, and Proposals, see [Compare](/docs/choose-and-measure-models/compare).

## What is shipped today

This page documents what runs on Kitman today:

- Live-traffic Experiment designs for Agent Rules: `split` and `canary`, with explicit shares or steps, person-written guardrails, manual canary advancing, within-step pairing, and automatic guardrail vetoes.
- Per-Runner quota views (`kitman quota`, `GET /v1/workspaces/:workspaceId/quota`, `quota.view`, and **Runners → Quota**), backed by Harness-reported reset events and median estimated window lengths.
- A versioned model price catalogue (`2027-01-02.1`), revisioned per-field overrides (allowing `0` for subscriptions), the `price.usd` Signal, and lower-is-better dollar verdicts.
- Revisioned Budgets over UTC calendar periods (`day`, `week`, `month`), exposed as `budget.<name>.*` Facts for conditional Agent Rules. Budgets never stop work.
- Tokens measure usage, not dollar price. Never treat token counts as dollar spend.
- `measure.quality` (`finding_fates`) is not yet supported for `split` or `canary` Experiments, because live-traffic finding comparisons require paired evaluations. Training-data consent continues to gate every layer.

## Split and canary Experiments

`split` and `canary` Experiments assign **live** Steps to arms using sticky per-unit assignments (`step`, `run`, `task`, or `person`). Once a unit is assigned, it keeps its arm. Kitman buckets each new `(experimentId, unitKey)` deterministically with SHA-256 mod 100 against the current `{ arm: percent }` shares.

| Design   | Traffic split                                                                     | Arms allowed |
| -------- | --------------------------------------------------------------------------------- | ------------ |
| `split`  | Fixed integer percentages (`shares`) summing to `100` for the whole Experiment.   | 2 or more    |
| `canary` | Strictly increasing integer percent `steps` (`1..100`) for the single challenger. | Exactly 2    |

In a `canary` Experiment, the baseline receives `100 - challengerPercent` at each step. For example, `steps: [5, 25, 100]` starts at 5% challenger (95% baseline), then moves to 25%, then 100%.

### Validation rules

When you create, update, or start a `split` or `canary` Experiment with Agent Rule arms, Kitman enforces these rules:

- **`shares` (`split` only):** required; every declared arm must be present with an integer percent `>= 1`, and the values must sum to `100`. Unknown or missing arm names are refused.
- **`steps` (`canary` only):** required; must be a non-empty array of strictly increasing integer percents in `[1, 100]`, and the Experiment must declare **exactly 2 arms**.
- **`guardrails` (both `split` and `canary`):** required; must contain at least one entry with a unique supported `signal` and a finite numeric `margin`.
- **`measure.quality`:** refused on `split` and `canary` Experiments (`finding_fates` requires paired evaluations).
- **Overlap and error rate:** the same per-Owner overlap lock and `errorRate` rules (default `0.05`) apply as in [Compare](/docs/choose-and-measure-models/compare#overlap-rule).

When you start the Experiment, Kitman pins every referenced Model Profile to its current revision onto each arm. Starting a `canary` Experiment sets `currentStepIndex` to `0`.

`split` and `canary` Experiments patching `similar()` retrieval mode or Classifier arms (`classifierRevision` or `neighbourExamples`) do not require `shares`, `steps`, or `guardrails`.

### Guardrails and margins

Guardrails let you stop a challenger from harming live traffic without picking hidden thresholds in Kitman. Every margin is written by a person.

Supported guardrail Signals and their valid margin bounds are:

| Signal                                                                                                       | Kind      | Direction          | Allowed `margin` | Veto condition (`nPairs > 0`)  |
| ------------------------------------------------------------------------------------------------------------ | --------- | ------------------ | ---------------- | ------------------------------ |
| `served`                                                                                                     | `boolean` | `higher_is_better` | `[0, 1)`         | `interval.high < -margin`      |
| `tokens.input`, `tokens.output`, `tokens.cache`, `price.usd`, `latency.ms`, `attempts.to_serve`, `holds.hit` | `numeric` | `lower_is_better`  | `[0, 0.5)`       | `interval.high < 0.5 - margin` |

Enum Signals (`failed.reason` and `finding.fate`) cannot be used as guardrails; use `served` instead.

Kitman splits the Experiment's `errorRate` across all guardrails using Bonferroni:

```text
guardrailAlpha = errorRate / guardrails.length
```

For each challenger and guardrail, Kitman runs the anytime-valid betting confidence sequence over within-step pairs:

- For `served` (`difference` kind, domain `[-1, 1]`): the per-pair value is `challengerUnitRate - baselineUnitRate` (intention-to-treat, so fallbacks count against the assigned arm). A veto fires when `interval.high < -margin`.
- For numeric Signals (`sign` kind, domain `[0, 1]`): the per-pair value is `1` if challenger mean `<` baseline mean, `0.5` on a tie, and `0` if higher. A veto fires when `interval.high < 0.5 - margin`.

### Advancing a canary Experiment

Canary Experiments never advance on their own. Advance from one step to the next after inspecting progress and verdicts.

```sh
kitman experiment advance <e>
kitman experiment advance <e> --team platform --json
```

Only a person (a Workspace owner or admin for Workspace Experiments, or a member with Team content access for Team Experiments), or that person's own signed-in agent outside any Step or Run passing `personsWords`, may advance a canary Experiment. Converse sessions, autonomous agents, and Step credentials are refused.

Advancing writes an `advanced` revision and increments `currentStepIndex` by `1`. Kitman refuses to advance when the Experiment:

- is not a `canary` design,
- is not `running`,
- has been vetoed by a guardrail, or
- is already at its last step.

### Within-step pairing

When a `canary` Experiment moves to a new step, new units record the new `stepIndex` on first assignment, while existing units keep both their arm and original `stepIndex`. For `split` Experiments, every unit uses `stepIndex: 0`.

To compute both guardrail checks and measure verdicts without mixing traffic regimes across canary steps, Kitman builds **within-step pairs**:

1. Group completed, non-vetoed units by `stepIndex`.
2. Within each `stepIndex`, sort baseline and challenger units by `completedAtMs`, then `unitKey`.
3. Pair the _k_-th completed challenger unit with the _k_-th completed baseline unit. Pairs never cross steps.

For `task` units, completion anchors to the first terminal Run for that Task so later Runs on the same Task cannot shift pairing order.

### Vetoes

After a `StepAttempt` carrying a `split` or `canary` arm settles, Kitman evaluates the Experiment's guardrails inside a transaction holding `experiments FOR UPDATE`. On the first guardrail that trips its veto condition:

1. Kitman persists `veto` on the Experiment (`signal`, `margin`, `challenger`, `baseline`, `interval`, `nPairs`, `errorRate`, `stepIndex`, and `vetoedAt`).
2. The Experiment stays `status: "running"`, so live routing keeps matching it and redirects **both new and existing** challenger units to `baseline`, marking `vetoed: true` on the Choice Record (and `assignedArm` when an existing challenger unit was redirected). Retried Steps check for a veto and redirect before relaunching.
3. Kitman writes a `vetoed` revision (with `createdBy: "system"`).
4. Kitman sends one `experiment_vetoed` Inbox notification to each editor of the Experiment (respecting private Team visibility and Workspace notification preferences).

Pre-veto history stays unconfounded: units assigned after a veto (`vetoedAt` set) and attempts redirected by a veto (`choiceRecord.arm.vetoed === true`) are excluded from live-traffic pairs and guardrail checks.

The following diagram shows how a live `canary` Experiment flows from draft to advance, veto, or stop:

```mermaid
flowchart LR
  Draft["draft (steps & guardrails validated)"] -->|"start"| Step0["running (step 1)"]
  Step0 -->|"person advances"| StepN["running (next step)"]
  Step0 -->|"guardrail tripped"| Vetoed["running (vetoed: routes to baseline)"]
  StepN -->|"guardrail tripped"| Vetoed
  Step0 -->|"all_decided or stop"| Ended["concluded / stopped"]
  StepN -->|"all_decided or stop"| Ended
  Vetoed -->|"manual stop"| Ended
```

### Example: canary rollout with `served` and `price.usd` guardrails

Save `reviewer-canary.json`:

```json
{
  "name": "Reviewer canary (astra vs sol)",
  "match": { "agent": "reviewer", "role": "reviewer" },
  "arms": [
    { "name": "sol", "set": { "candidates": ["sol"] } },
    { "name": "astra", "set": { "candidates": ["astra"] } }
  ],
  "baseline": "sol",
  "design": "canary",
  "steps": [5, 25, 100],
  "guardrails": [
    { "signal": "served", "margin": 0.1 },
    { "signal": "price.usd", "margin": 0.25 }
  ],
  "unit": "step",
  "measure": {
    "signals": ["served", "price.usd", "latency.ms"]
  }
}
```

Create, start, inspect, and advance the canary:

```sh
kitman experiment create --file reviewer-canary.json --error-rate 0.05
kitman experiment start <exp-id>
kitman experiment show <exp-id>
kitman experiment advance <exp-id>
```

On the web app, open **Loops → Agents → Experiments** (`/loops/-/agents?tab=experiments`) and click **New experiment**, fill in **Design**, **Unit**, **Steps (%)** (or arm share percentages for `split`), **Guardrails** (**Add guardrail**, **Signal**, **Margin**), and **Error rate**, then manage the rollout from `/loops/-/agents/experiments/<id>` using **Start**, **Advance**, **Stop**, and **Propose \<arm\>**. When a guardrail vetoes the Experiment, the detail page displays the veto banner and **History** lists the `vetoed` revision.

## Quota view and what is estimated

When a Runner hits a Harness quota refusal (`out_of_quota`) and the Harness **reports its own reset timestamp**, Kitman records an immutable row in `harness_reset_events` (`runnerId`, `harness`, `model`, `reason`, `reportedResetAt`, `reportedAt`, and `attemptId`). Stand-in 30-minute holds and non-quota hold reasons (`rate_limited`, `login_refused`, `failed_to_start`, `harness_error`) are **never** recorded as reset events.

Read the quota view from any surface:

```sh
kitman quota
kitman quota --harness antigravity
kitman quota --team platform --json
```

In the web app, open **Runners** (`/runners`) and scroll to the **Quota** section.

`GET /v1/workspaces/:workspaceId/quota` (`quota.view`) requires a `human` or `delegated_agent` actor and rejects bare `agent` actors.

### What is reported vs what is estimated

Every row represents one `(runnerId, harness, model)` bucket (`model: null` means Harness-wide). Runners are counted with the same eligibility rules as `kitman runner models`.

| Field                 | Reported or estimated | Details                                                                                                                |
| --------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `account`             | Unavailable           | Shown as `per Runner` with `identity: "unavailable"` because no Harness reports an account identity yet.               |
| `currentHold`         | Reported              | Active Runner hold (`until > now`) with `reason`, `until`, optional `wayIn`, and optional `quotaResetsAt`.             |
| `recentResets`        | Reported              | Up to 10 most recent Harness-reported reset events, newest first.                                                      |
| `estimatedWindow`     | **Estimated**         | Median gap (`lengthMs`, `gapCount`) between successive distinct reported reset times; `label` is always `"estimated"`. |
| `usageSinceLastReset` | Measured (readable)   | Token totals and `price.usd` sum across **readable** attempts strictly after the latest reported reset.                |

Kitman returns `estimatedWindow: null` when fewer than two distinct reset timestamps have been reported for that bucket. When `usageSinceLastReset` has unpriced attempts, the **Quota** table displays the partial USD sum alongside `(<n> unpriced)`, or `unknown (<n> unpriced)` when no attempt in the window has a known `price.usd` Signal.

Because no Harness reports an account identity, two Runners logged into the same subscription appear as separate `per Runner` buckets.

## Model price catalogue and per-field overrides

Kitman ships a versioned list-price catalogue (`MODEL_PRICE_CATALOGUE_VERSION = "2027-01-02.1"`) in USD per 1,000,000 tokens for `input`, `output`, and `cache` token classes. Each entry also carries `aliases`, optional `contextWindow`, `asOf`, and a pricing `source` URL.

Shipped entries currently cover:

- `antigravity/gemini-4-neon` (aliases for `-low`, `-medium`, `-high`, `-xhigh`)
- `antigravity/claude-opus-5-5` (aliases for `-low`, `-medium`, `-high`, `-xhigh`)
- `claude/opus`, `claude/sonnet`, `claude/haiku`
- `codex/gpt-6.3-astra`
- `pi/openai-codex/gpt-6.3-astra`
- `opencode/deepseek-v4.1-flash`

For context windows, Kitman resolves in order: Model Profile `contextWindow`, then Runner-reported `contextWindow`, then the shipped catalogue entry's `contextWindow`.

### Per-field resolution order

Every token class (`input`, `output`, `cache`) resolves **independently** across five layers from highest priority to lowest:

1. `team_profile` (**Team Profile** override)
2. `team_model` (**Team model** override)
3. `workspace_profile` (**Workspace Profile** override)
4. `workspace_model` (**Workspace model** override)
5. `catalogue` (**Catalogue** list price)

An exact Harness match wins over a harness-agnostic override within the same layer.

**`0` is a valid override value** (for example, flat-rate subscriptions where per-token spend is `$0`). Setting a field to `0` blocks inheritance from lower layers; only omitting a field (`undefined` / `null`) lets it inherit.

### View and set model prices

```sh
kitman price list
kitman price list --harness antigravity
kitman price show gemini-4-neon-high
kitman price set gemini-4-neon --output 10 --team backend
kitman price set opus --harness claude --input 0 --output 0 --cache 0
kitman price history gemini-4-neon --team backend
```

Pass `--profile <p>` to scope `show`, `set`, or `history` to a named Model Profile. Every `set` writes an immutable revision (`model_price_override_revisions`) and requires at least one of `input`, `output`, or `cache` as a finite number `>= 0`.

In the web app, open **Loops → Agents → Prices** (`/loops/-/agents?tab=prices`). It shows three sections: **Effective prices by Profile**, **Active overrides**, and **Catalogue**. Click **New override** or **Override** (or **Edit override** / **Edit**), enter USD per 1M tokens for **Input ($ / 1M)**, **Output ($ / 1M)**, or **Cache ($ / 1M)** (leave blank to inherit, or clear a field with its clear button), and click **Save override**. Click **History** to inspect prior override revisions.

`PUT /v1/workspaces/:workspaceId/prices/:model` requires a `human` or `delegated_agent` actor and rejects bare `agent` actors. Workspace overrides require a Workspace owner or admin. Team overrides require Team content access (any member who can open the Team).

## The `price.usd` Signal and dollar verdicts

For each agent `StepAttempt`, Kitman computes and emits (or supersedes) the `price.usd` attempt Signal (`subjectKind: "attempt"`, `key: attemptId`, `unit: "usd"` when priced).

Kitman chooses the lookup model key in order:

1. `chosen_model`: the chosen candidate's `model` from the Choice Record.
2. `reported_model`: `launchJson.ranModel` when the chosen candidate named no model.
3. `none`: no model key available.

The calculation sums `(tokens / 1_000_000) * usdPerMillion` across `input`, `output`, and `cache` using the resolved per-field prices. Its `attribution` (`kind: "price.usd"`) records `lookupSource`, `harness`, `requestedModel`, `canonicalModel`, `catalogueId`, `catalogueVersion`, optional `profileId`/`profileRevision`, and per-field provenance (`usdPerMillion`, `layer`, and `overrideRevisionId` or `catalogueVersion`).

When Kitman cannot compute a price, it emits `valueKind: "unknown"` with one of these `unknownReason` codes:

| `unknownReason`      | Meaning                                                                           |
| -------------------- | --------------------------------------------------------------------------------- |
| `tokens_unknown`     | Reported token counts are missing or invalid.                                     |
| `missing_model`      | Neither the chosen candidate nor `launchJson.ranModel` provided a model name.     |
| `model_uncatalogued` | No catalogue entry matches and no price overrides exist for the model.            |
| `missing_price`      | A token class with count `> 0` has no price after inheritance (`missingClasses`). |

Query `price.usd` with `kitman signals` like any attempt Signal:

```sh
kitman signals price.usd tokens.input --agent reviewer --since 2026-12-01 --by harness,model
```

In Experiments (`replay`, `paired`, `shadow`, `split`, and `canary`), `price.usd` is a **non-ITT `sign` measure** with direction `lower_is_better` and null point `0.5`:

- Per-cluster (or per-pair) statistic is `1` when the challenger mean is strictly lower than baseline, `0.5` on a tie, and `0` when higher.
- Attempts whose `price.usd` Signal is missing or `unknown` drop out under `excluded.missingData`.
- Fallbacks exclude the pair under `excluded.armUnavailable`.

## Budgets as Facts

A **Budget** is a named, revisioned USD allowance over a calendar UTC period (`day`, `week`, or `month`). Budgets **never stop or block work**. Instead, they expose typed Facts under `budget.<name>.*` so conditional Agent Rules can route differently as spend approaches or passes the allowance, or when spend is incomplete.

Budget names follow the same lowercase slug rule as Model Profiles and Classifiers (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, up to 80 characters). `amountUsd` (`--amount`) is required and must be a finite number strictly greater than `0`. There is no default amount.

### UTC calendar periods and matching

Every Budget aggregates terminal StepAttempts (`completed`, `failed`, `canceled`) in its current half-open calendar UTC period `[periodStart, periodEnd)`:

| `period` | Window in UTC                                              |
| -------- | ---------------------------------------------------------- |
| `day`    | `[YYYY-MM-DDT00:00:00.000Z, next day 00:00:00.000Z)`       |
| `week`   | ISO week starting Monday `00:00:00.000Z` UTC (7 days)      |
| `month`  | `[YYYY-MM-01T00:00:00.000Z, next month 1st 00:00:00.000Z)` |

An attempt's timestamp is `completedAt`, falling back to `startedAt`, then `createdAt`.

Optional `match` filters restrict which attempts count toward a Budget:

- `agent` (`--agent <a>`): matches that Agent family (`extendsChain`) by default.
- `exact` (`--exact`): restricts `agent` to that exact Agent ID (ignored when `agent` is unset).
- `loop` (`--loop <l>`): restricts to Runs of that Loop ID.

Omitting `match` counts all matching terminal attempts in scope.

### Team shadowing and privacy scoping

- **Team shadows Workspace:** when a Team defines a Budget with the same `name` as a Workspace Budget, the Team Budget shadows the Workspace Budget for that Team's Runs, Rules, and Team-scoped reads.
- **Private Teams stay isolated:** a **Team** Budget sums only attempts and active `price.usd` Signals owned by that Team. A **Workspace** Budget sums only non-private Teams and Workspace-level attempts and Signals, so private Team spend never leaks into a Workspace Budget or another Team's Choice Record.

### The five `budget.<name>.*` Facts

Every active effective Budget exposes five typed Facts:

| Fact                        | Type      | Value when `complete` is `true`      | Value when `complete` is `false` (`unpriced > 0`) |
| --------------------------- | --------- | ------------------------------------ | ------------------------------------------------- |
| `budget.<name>.spent`       | `number`  | Sum of known `price.usd` (`>= 0`)    | `unknown`                                         |
| `budget.<name>.remaining`   | `number`  | `amountUsd - spent` (may be `< 0`)   | `unknown`                                         |
| `budget.<name>.spent_share` | `number`  | `spent / amountUsd` (may exceed `1`) | `unknown`                                         |
| `budget.<name>.complete`    | `boolean` | `true`                               | `false`                                           |
| `budget.<name>.unpriced`    | `int`     | `0`                                  | Count of attempts missing a known `price.usd`     |

In the Budgets UI and API status (`budget.status`), `spentUsd`, `remainingUsd`, and `spentShare` are still returned even when `complete` is `false`, labelled as an **upper bound** for remaining spend and **Incomplete (\<n\> unpriced)**. In Agent Rule **predicates**, however, `spent`, `remaining`, and `spent_share` become `unknown` whenever `unpriced > 0` so a rule never mistakes a partial spend total for the full total.

### Partial-spend routing example

Because a predicate on an `unknown` Fact evaluates to `false` unless it explicitly checks `unknown: true`, a rule that only tests `{ "fact": "budget.x.remaining", "lt": N }` would silently stop matching as soon as a single attempt lacks a price.

To route on partial spend safely—switching to a cheaper profile when remaining allowance falls below `N` **or** when remaining spend is `unknown`—use `any` with `unknown: true`:

```json
{
  "any": [
    { "fact": "budget.x.remaining", "lt": N },
    { "fact": "budget.x.remaining", "unknown": true }
  ]
}
```

Here is a runnable example using a daily `build` Budget named `daily-build` (`$25` UTC day) and a `sonnet` fallback profile when remaining spend drops below `$5` or is `unknown`:

```sh
kitman budget set daily-build --amount 25 --period day --loop build --team backend
kitman budget show daily-build --team backend
kitman agent set implementer --when '{"any":[{"fact":"budget.daily-build.remaining","lt":5},{"fact":"budget.daily-build.remaining","unknown":true}]}' --profile sonnet --team backend
```

Manage and inspect Budgets from the CLI:

```sh
kitman budget list
kitman budget list --team backend
kitman budget history daily-build --team backend
kitman budget delete daily-build --team backend
```

Deleting a Budget appends a `deleted` revision and keeps prior revisions readable in `history`.

In the web app, open **Loops → Agents → Budgets** (`/loops/-/agents?tab=budgets`). Click **New budget**, fill in **Name**, **Amount (USD)**, **Period**, and optional **Agent filter (optional)**, **Exact Agent match only**, and **Loop filter (optional)**, then click **Save budget**. Each row shows **Amount**, **Spent** (with percentage), **Remaining** (marked **upper bound** when incomplete), **Match**, completeness badge (**Complete** or **Incomplete (\<n\> unpriced)**), revision, **Edit**, **History**, and **Delete**.

`PUT /v1/workspaces/:workspaceId/budgets/:name` and `DELETE /v1/workspaces/:workspaceId/budgets/:name` require a `human` or `delegated_agent` actor and reject bare `agent` actors. Workspace Budgets require a Workspace owner or admin to create, edit, or delete. Team Budgets require Team content access.

## Web, CLI, API, and MCP reference

### Web paths

- **Experiments tab:** `/loops/-/agents?tab=experiments` and detail page `/loops/-/agents/experiments/<id>` (**Start**, **Advance**, **Stop**, **Propose \<arm\>**).
- **Prices tab:** `/loops/-/agents?tab=prices` (**Effective prices by Profile**, **Active overrides**, **Catalogue**, **New override**).
- **Budgets tab:** `/loops/-/agents?tab=budgets` (**New budget**, **Edit**, **History**, **Delete**).
- **Quota section:** `/runners` (**Quota** table).

### Operations across surfaces

| Action             | CLI                                                                                                                                  | HTTP endpoint                                              | Code Mode operation   |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- | --------------------- |
| Advance canary     | `kitman experiment advance <e> [--team <team>] [--json]`                                                                             | `POST /v1/workspaces/:workspaceId/experiments/:id/advance` | `experiments.advance` |
| View quota         | `kitman quota [--harness <h>] [--team <team>] [--json]`                                                                              | `GET /v1/workspaces/:workspaceId/quota`                    | `quota.view`          |
| List prices        | `kitman price list [--harness <h>] [--team <team>] [--json]`                                                                         | `GET /v1/workspaces/:workspaceId/prices`                   | `prices.list`         |
| Show price         | `kitman price show <model> [--harness <h>] [--profile <p>] [--team <team>] [--json]`                                                 | `GET /v1/workspaces/:workspaceId/prices/:model`            | `prices.show`         |
| Set price override | `kitman price set <model> [--harness <h>] [--profile <p>] [--input <usd>] [--output <usd>] [--cache <usd>] [--team <team>] [--json]` | `PUT /v1/workspaces/:workspaceId/prices/:model`            | `prices.override`     |
| Price history      | `kitman price history <model> [--harness <h>] [--profile <p>] [--team <team>] [--json]`                                              | `GET /v1/workspaces/:workspaceId/prices/:model/history`    | `prices.history`      |
| List Budgets       | `kitman budget list [--team <team>] [--json]`                                                                                        | `GET /v1/workspaces/:workspaceId/budgets`                  | `budgets.list`        |
| Show Budget        | `kitman budget show <name> [--team <team>] [--json]`                                                                                 | `GET /v1/workspaces/:workspaceId/budgets/:name`            | `budgets.show`        |
| Set Budget         | `kitman budget set <name> --amount <usd> --period <day\|week\|month> [--agent <a>] [--exact] [--loop <l>] [--team <team>] [--json]`  | `PUT /v1/workspaces/:workspaceId/budgets/:name`            | `budgets.set`         |
| Delete Budget      | `kitman budget delete <name> [--team <team>] [--json]`                                                                               | `DELETE /v1/workspaces/:workspaceId/budgets/:name`         | `budgets.delete`      |
| Budget history     | `kitman budget history <name> [--team <team>] [--json]`                                                                              | `GET /v1/workspaces/:workspaceId/budgets/:name/history`    | `budgets.history`     |

Team-scoped calls pass `teamId` in the query string (for `GET`/`DELETE`) or JSON body (for `POST`/`PUT`/`PATCH`).

## Related pages

- [Override](/docs/choose-and-measure-models/override): define Model Profiles, validate them against Runner model lists, and write unconditional Agent Rules.
- [Route](/docs/choose-and-measure-models/route): route Agents by typed Facts, planned file paths, diff stats, static Classifiers, and conditional Agent Rules.
- [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags): add Classifier model stages, excerpt budgets, visibility caching, privacy fences, `wait auto`, and corrections.
- [See](/docs/choose-and-measure-models/see): inspect Choice Records, **Why this model**, Review finding fates, and Agent performance reports.
- [Compare](/docs/choose-and-measure-models/compare): run A/A and `replay`, `paired`, or `shadow` Experiments, read anytime-valid verdicts, and review Proposals.
