---
title: Override
description: Define reusable Model Profiles, validate them against Runner model lists, and apply unconditional Agent Rules in a fixed order.
---

# Override

Use Model Profiles and unconditional Agent Rules to change which model, effort, skills, and instructions an Agent runs with, without forking or redeploying a Kit. Every change is stored in Kitman as an immutable revision, and each StepAttempt records what applied in its [Choice Record](/docs/choose-and-measure-models/see#choice-records).

This page covers Model Profiles and unconditional Agent Rules. For conditional rules, Facts, and static Classifiers, see [Route](/docs/choose-and-measure-models/route). Kits keep owning `network`, `sandbox`, and `tools`.

## Model Profiles

A Model Profile is a named Harness, model, optional effort, and optional context window kept by a Workspace or a Team. Because Agent Rules name Profiles instead of raw model IDs, moving to a new model version is one edit.

Profile names are lowercase slugs (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, up to 80 characters), unique per Owner. Supported Harness IDs are `claude`, `codex`, `pi`, `opencode`, and `antigravity`.

Manage Profiles from the CLI or in the web app under **Loops → Agents → Profiles** (`/loops/-/agents?tab=profiles`):

```sh
kitman profile list --team platform
kitman profile show opus --team platform
kitman profile set opus --harness claude --model opus --effort high
kitman profile set opus --harness claude --model opus --effort high --context-window 200000 --json
kitman profile delete reviewer-alt --team platform
kitman profile history reviewer-alt --team platform
kitman profile restore reviewer-alt --revision 1 --team platform
```

Omit `--team` to read or change Workspace Profiles. `kitman profile set` creates a Profile or updates the existing one at that Owner. When you update a Profile with `kitman profile set`, omitting `--effort` or `--context-window` clears that field.

### Validate Profiles against Runner model lists

Before saving a Profile, check which models online Runners offer for the Workspace or Team:

```sh
kitman runner models
kitman runner models --team platform
kitman runner models --team platform --harness antigravity --json
```

`kitman runner models` unions models reported by online Runners eligible for that Owner (excluding deploy-role Runners and any `disabledHarnesses` or `disabledModels` in Runner settings). When a Runner cannot report a Harness's model list, it appears under `status: unknown` with a reason.

Whenever you save or restore a Model Profile, Kitman checks its launch model against that same summary. Validation never refuses a save; it keeps the Profile and prints a warning when the choice cannot be verified:

| Warning code             | Meaning                                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `harness_not_offered`    | No online Runner eligible for this Owner offers the Harness.                                                |
| `harness_models_unknown` | Every counted Runner reports an unknown model list for the Harness.                                         |
| `model_not_offered`      | No counted Runner lists the launch model. When listed IDs share the same prefix, the warning includes them. |

### Antigravity effort-suffixed IDs

The `antigravity` Harness (`agy` 1.6.6) rejects passing `--effort` alongside models that manage effort themselves or encode effort in the model ID:

- `gemini-pro-orchestrator-neon` and `gemini-pro-orchestrator` take no `--effort` and no effort suffix.
- Model IDs matching `/-(?:low|medium|high|xhigh)$/` (such as `gemini-4-neon-medium` or `gemini-4-neon-high`) take no `--effort`.

When validating an `antigravity` Model Profile against Runner model lists, Kitman applies three rules:

- It appends `-${effort}` to compute the expected model ID for an unsuffixed model with `effort` set (for example, `gemini-4-neon` with `medium` checks `gemini-4-neon-medium`).
- It leaves already-suffixed models and both orchestrator models unchanged.
- It accepts the suffixed ID, or the unsuffixed base model when the Harness lists it unsuffixed.

At launch time, Kitman does not append `-${effort}`. It passes `--model <id> --effort <effort>` for unsuffixed models, and omits `--effort` for `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, and IDs matching `/-(?:low|medium|high|xhigh)$/`.

The same guard prevents an Agent Rule's `effort` from attaching an incompatible effort to an `antigravity` candidate. See [Antigravity Neon choices](/docs/choose-and-measure-models/see#antigravity-neon-choices) for launch flag behavior.

### Profile names resolve for the consuming Team

Team Profiles shadow Workspace Profiles of the same name. A Workspace Agent Rule that names `opus` resolves to the Workspace's `opus` Profile for Teams without their own, and to a Team's own `opus` Profile for any Team that defines one.

Because rules reference Profile names, deletion follows ownership rules:

- Deleting a **Workspace** Profile is refused (`model_profile_in_use`) while any Workspace rule names it, or while any Team rule names it in a Team that has no active shadow Profile of that name.
- Deleting a **Team** Profile that shadows a Workspace Profile is allowed. The response lists the Team rules (`shadowedRules`) that now resolve to the Workspace Profile.
- Deleting a **Team** Profile with no Workspace Profile of that name is refused while a Team rule names it.

## Unconditional Agent Rules

An unconditional Agent Rule is a `{ match, set }` patch owned by a Workspace or Team. Manage rules in the CLI or under **Loops → Agents → Rules** (`/loops/-/agents?tab=rules`):

```sh
kitman agent rules
kitman agent rules --team platform --json
kitman agent set reviewer --profile reviewer-alt --team platform
kitman agent set reviewer,plan-reviewer --profile opus,sonnet
kitman agent unset reviewer --team platform
```

Omit `--team` on `kitman agent rules`, `set`, and `unset` to inspect or change Workspace rules.

### Match fields and Agent families

A rule's `match` accepts three optional fields:

- `agent`: one Agent ID or a list of Agent IDs. Matching uses **Agent family** semantics: matching `implementer` also matches `planned-implementer` and any other Agent whose `extendsChain` contains `implementer`. Omitting `agent` (via API, MCP, or web) matches every Agent in every Loop.
- `role`: the Loop's own name for the Agent (the Step's role), passed via `--role <role>`.
- `loop`: a Loop ID, passed via `--loop <loop>`.

`kitman agent set` requires at least one Agent ID (`<agent>[,<agent>...]`). It creates or updates the rule with the exact canonical `match`, keeping fields you omit. Pass `--clear` with `candidates`, `effort`, `skills`, or `instructions` to remove a field from an existing rule. `kitman agent unset` deletes the rule matching the exact arguments.

### Fields a rule can set

A rule's `set` patches any combination of four fields:

- `candidates`: an ordered list of Model Profile names or inline `{ harness, model?, effort? }` choices. On the CLI, pass `--profile <p>[,<p>...]`. When a winning rule sets `candidates`, it replaces the Agent's base choices and Kit `fallbacks`.
- `effort`: `low`, `medium`, `high`, or `xhigh`, passed via `--effort <e>`.
- `skills`: Kit skill names to add or remove, passed via `--add-skill <s>` and `--remove-skill <s>`.
- `instructions`: `## Heading` section patches using `append` or `replace` mode.

A rule never changes `network`, `sandbox`, or `tools`; those stay in Kits. A rule also never bypasses the training-data consent gate: a provider that trains on what it is sent stays out until a Workspace admin accepts it. If consent drops every candidate a rule declared, Kitman falls back to dynamic routing and marks `candidatesDropped: true` on that rule in the Choice Record.

## Resolution order

When a Step starts, every matching rule applies in a fixed declared order. No rule wins by being more specific; a later field wins.

The following diagram shows the order Kitman applies when building a Step's choices:

```mermaid
flowchart LR
  Base["Dynamic routing and Kit Agent"] --> WsRules["Workspace rules (position order)"]
  WsRules --> TeamRules["Team rules (position order)"]
  TeamRules --> RunOverride["Run override (candidates[0])"]
```

1. **Dynamic routing baseline and Kit Agent:** starts from Kitman's dynamic routing defaults and the Kit's Agent (a Team's Kit extends its Workspace's; an explicit Kit pin sets the base candidates).
2. **Workspace rules:** unconditional rules in `position` order, then conditional rules in `position` order (see [Route](/docs/choose-and-measure-models/route#conditional-rules-and-resolution-order)).
3. **Team rules:** unconditional rules in `position` order, then conditional rules in `position` order.
4. **Explicit Run override:** when a Run sets `harnessOverride` or `modelOverride` in `run.triggerJson.metadata`, Kitman collapses `choices` to a single element containing the rewritten `candidates[0]` (dropping remaining and fallback candidates) and records `source.kind: "run_override"` without rule or Profile provenance.

Reordering rules changes their `position` and writes a `reordered` revision for each rule that moved.

Inspect how a Team or Loop resolves Agents with `kitman agent list`:

```sh
kitman agent list --team platform
kitman agent list --team platform --loop build
```

Without `--team`, `kitman agent list` uses the active Team, or only the Workspace layer when none is active. Adding `--loop <loop>` resolves each role in that Loop and prints matching rules and expanded Profiles.

## How a rule's effort interacts with candidates

When a matching rule sets `effort`, that effort becomes the Step's effective effort (winning over the Agent's base effort).

- If a rule also sets `candidates`, each candidate that **omits** `effort` (whether a Profile or an inline choice) gets the effective effort. Kitman leaves `effort` off when `antigravity` rejects it for that model ID.
- A candidate that **already names** an `effort` keeps its own effort. The rule's `effort` fills missing effort; it never overrides a candidate's own effort.
- If no matching rule sets `candidates`, the rule's `effort` becomes the base effort passed into routing and updates the Agent's effective effort.

```sh
kitman agent set implementer --effort high --team platform
```

## Patch skills and instruction sections

Skills and instructions apply in resolution order across all matching rules, after the Kit's base Agent.

### Skills

Kitman checks skill names against the skills your Owner's Kits provide when you save a rule, and refuses unknown names (`unknown_kit_skill`). Each matching rule applies `add` first, then `remove`:

```sh
kitman agent set reviewer --add-skill code-review --remove-skill legacy-review --team platform
kitman agent set reviewer --clear skills --team platform
```

If a later Kit upgrade removes a skill that an existing rule names, Kitman skips that missing skill at Step start and records it under `rules[].skippedSkills` in the Choice Record.

### Instruction sections

An instruction patch targets one `## Heading` section with a text body (up to 20,000 characters) and a mode:

- `append` (CLI default): adds the body to the end of the matching section, or appends a new section if the heading is absent. An empty `append` on an existing section leaves instructions unchanged.
- `replace`: replaces the matching section's body, or appends a new section if the heading is absent.

Matching is strictly scoped to the target heading. Any `## ` lines inside the patch body (fenced or unfenced) stay inside that section rather than creating or replacing other sections.

```sh
kitman agent set reviewer --instructions-section "## House rules" --instructions-file ./house-rules.md --append --team platform
kitman agent set reviewer --instructions-section "## House rules" --instructions-file ./house-rules.md --replace --team platform
kitman agent set reviewer --clear instructions --team platform
```

In a Choice Record, `skills` and `instructions` appear in `rules[].fields` only when that rule changed them.

## Flags after Kit upgrades and revisions

A Kit deploy, install, or remove never deletes an Agent Rule and never bumps its revision. Instead, Kitman re-checks active rules against the Owner's current Kit Agents and skills and attaches flags to rules that name something missing:

| Flag kind       | When it applies                                                                              |
| --------------- | -------------------------------------------------------------------------------------------- |
| `agent_missing` | A name in `match.agent` is no longer provided by the Owner's Kits.                           |
| `skill_missing` | A name in `set.skills.add` or `set.skills.remove` is no longer provided by the Owner's Kits. |

Each flag records `kind`, `name`, and a `since` timestamp that stays unchanged while the flag remains active. When a rule moves from zero flags to at least one flag, Kitman sends one `agent_rule_flagged` Inbox notification, respecting Workspace notification preferences. That notification goes to Workspace owners and admins for Workspace rules, Team members for private Teams, and Workspace members for open Teams. When the missing Agent or skill returns, or the rule is edited or deleted, the flag clears and open notifications resolve.

Every edit to a Model Profile or an Agent Rule writes an immutable revision with its author and timestamp:

- **Model Profile actions:** `created`, `updated`, `deleted`, and `restored`.
- **Agent Rule actions:** `created`, `updated`, `reordered`, `deleted`, and `restored`.

Deleting a Profile or rule writes a `deleted` revision so its history stays readable. Restoring a prior non-deleted revision writes a new `restored` revision pointing to `restoredFromRevision`. For Model Profiles, use `kitman profile history` and `kitman profile restore`; for Agent Rules, use the **Rules** tab in the web app, the API, or MCP.

## Worked example: switch the reviewer for one Team

To switch `reviewer` to a different Model Profile for Team `platform` and verify what ran:

1. Check which models online Runners offer for Team `platform`:

   ```sh
   kitman runner models --team platform
   ```

2. Create a Model Profile for the Team using a model ID from that output:

   ```sh
   kitman profile set reviewer-alt --harness claude --model sonnet --effort medium --team platform
   ```

   If no eligible online Runner offers that model, Kitman saves the Profile and prints a warning explaining why.

3. Point `reviewer` at `reviewer-alt` with a Team unconditional Agent Rule:

   ```sh
   kitman agent set reviewer --profile reviewer-alt --team platform
   ```

4. Confirm the Team's rule and resolved Agent:

   ```sh
   kitman agent rules --team platform
   kitman agent list --team platform --loop build
   ```

   The output for `reviewer` shows the applied rule (`rules <ruleId>@r1`) and expanded Profile (`profiles reviewer-alt@r1`).

5. Start a Run for Team `platform` (for example, a Build or Review Run), then inspect the Choice Record for its `reviewer` Step:

   ```sh
   kitman run explain <run> --step reviewer
   ```

   The explanation lists three relevant sections:

   - **Launched:** the chosen Harness, model, and effort (`claude · sonnet · medium effort`).
   - **Candidates:** `1. claude · sonnet · medium effort` with provenance `Model Profile <profileId> (rev 1)` (or `Agent Rule <ruleId> (rev 1)` for inline choices).
   - **Rules and Profiles:** the applied rule revision (`Rule <ruleId> (rev 1)` with `Team <teamId> · set candidates`) and expanded Profile revision (`Profile reviewer-alt (<profileId>, rev 1)`).

To undo the override, remove the rule:

```sh
kitman agent unset reviewer --team platform
```

If you only want to roll back an edit to the Profile, inspect its history and restore the earlier revision:

```sh
kitman profile history reviewer-alt --team platform
kitman profile restore reviewer-alt --revision 1 --team platform
```

## Related pages

- [Route](/docs/choose-and-measure-models/route): route Agents with Facts, static Classifiers, conditional Agent Rules, and `kitman agent resolve`.
- [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags): add Classifier model stages, privacy fencing, `wait auto`, and human tag corrections.
- [See](/docs/choose-and-measure-models/see): inspect Choice Records, **Why this model**, Review finding fates, and Agent reports.
- [Compare](/docs/choose-and-measure-models/compare): measure models with Signals, Experiments, anytime-valid verdicts, and Proposals.
- [Agents](/docs/teach/agents): extend Agents, set house rules, and declare `fallbacks` in a Kit.
- [Agents and effort](/docs/loop-operations#agents-and-effort): layer merging rules, fallback inheritance, and `defineKit` overrides.
