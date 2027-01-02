---
title: Dynamic tags
description: Add Classifier model stages with budgeted inputs, visibility-partitioned caching, fenced toolless execution, wait auto, tentative and stale tags, and human corrections.
---

# Dynamic tags

When Task labels and static Fact rules can't classify a piece of work, add a **model stage** to a Classifier. Kitman runs a fenced, toolless `classifier` Agent in the background over declared, redacted, token-budgeted inputs and maps the result to the Classifier's closed tag set.

This page covers Classifier model stages, inputs and the excerpt budget, caching per visibility, privacy guarantees, `wait auto`, tentative and stale tags, and human tag corrections. For Model Profiles and unconditional rules, see [Override](/docs/choose-and-measure-models/override). For Facts, static Classifiers, and conditional Agent Rules, see [Route](/docs/choose-and-measure-models/route). For Choice Records and Agent reports, see [See](/docs/choose-and-measure-models/see).

## How stages decide a tag

Stages always run in the fixed order `human`, then `static`, then `model`. The first stage that returns a known tag value decides, and later stages don't override it.

The following diagram shows how a Classifier evaluates a Task or Run across all three stages:

```mermaid
flowchart LR
  Human["Human stage (correction, then labels)"] -->|"unknown"| Static["Static stage (Fact rules)"]
  Static -->|"unknown"| Model["Model stage (cache, then classifier Agent)"]
  Model -->|"shadow mode"| Unknown["unknown (prediction recorded)"]
  Model -->|"live mode"| Result["tag.<name> (or unknown)"]
  Human -->|"known"| Result
  Static -->|"known"| Result
```

1. **Human stage (`human`):** checks the Task's latest valid human correction first, then `<classifier>:<tag>` labels. An outdated correction is ignored and recorded as `correction_outdated`.
2. **Static stage (`static`):** evaluates ordered Fact predicates over platform and `work.*` Facts. Static entries can't read `tag.*` Facts.
3. **Model stage (`model`):** checks `run_classifications` and the visibility-partitioned cache, or runs the `classifier` Agent when human and static stages return `unknown`.

Every model stage has a `mode`:

- `shadow`: records the model's prediction in `reasons` (`shadow_mode`) and on the Task page, while returning `unknown` so routing doesn't depend on it. New model stages in the web editor start in `shadow` mode.
- `live`: publishes valid model tags as `tag.<name>` so conditional Agent Rules can match them.

The `classifier` Agent's output schema is generated from `{ tags, cardinality }`:

- For `cardinality: "one"`: `{ tag: <enum> | "unsure", reason }`.
- For `cardinality: "many"`: `{ tags: <enum>[], unsure?: true, reason }`, requiring at least one unique tag unless `unsure` is `true`.

`reason` is a single non-blank line without line breaks, up to 300 characters.

## Worked example: `complexity` end to end

This example creates a Workspace Classifier named `complexity` with `human`, `static`, and `model` stages. Small diffs are tagged `simple` statically, while ambiguous Tasks fall through to the model stage. It starts in `shadow` mode, moves to `live`, routes `implementer` by `tag.complexity`, and shows how to inspect and correct a Task's tag.

### Define the Classifier in `shadow` mode

Save the Classifier definition to `complexity.json`:

```json
{
  "name": "complexity",
  "description": "Estimated implementation complexity for routing implementer effort and models.",
  "cardinality": "one",
  "tags": [
    { "name": "simple", "description": "Contained change in one or two files with clear scope." },
    { "name": "standard", "description": "Typical feature or bug fix spanning a few modules." },
    { "name": "complex", "description": "Cross-cutting change, tricky state, or high architectural risk." }
  ],
  "stages": [
    { "kind": "human" },
    {
      "kind": "static",
      "entries": [
        {
          "when": {
            "all": [
              { "fact": "work.diff.files", "lte": 1 },
              { "fact": "work.diff.lines", "lte": 40 }
            ]
          },
          "tags": ["simple"]
        }
      ]
    },
    {
      "kind": "model",
      "mode": "shadow",
      "inputs": ["task.title", "task.description", "work.paths", "work.diff.stat", "work.diff.excerpt"]
    }
  ]
}
```

Upload the Classifier and confirm its stages:

```sh
kitman classifier set complexity --file complexity.json
kitman classifier show complexity
```

In the web app, open **Loops → Agents → Classifiers** (`/loops/-/agents?tab=classifiers`), click **New Classifier**, fill in the tags and static entry, click **Add model stage**, keep **Mode** set to **Shadow (`shadow`)**, select the declared inputs, and click **Create Classifier**. If no counted online Runner can run the `classifier` Agent toolless, the editor shows a warning.

### Add conditional rules

Create or check your Model Profiles (for example, `sonnet` and `opus`), then add Workspace rules that match `tag.complexity`:

```sh
kitman agent set implementer --when '{"fact":"tag.complexity","is":"complex"}' --profile opus
kitman agent set implementer --when '{"fact":"tag.complexity","is":"simple"}' --profile sonnet --effort low
```

When a Run starts, Kitman triggers the `complexity` model stage whenever an Agent Rule of the Run's Owners references `tag.complexity` and matches the Run's Loop (or leaves `match.loop` unset), unless the `human` or `static` stage already decided.

Because `complexity` starts in `shadow` mode, `tag.complexity` stays `unknown` when only the model stage answers. You can inspect predictions without changing routing.

### Dry-run and promote to `live`

Use `kitman agent resolve` to test the rules with explicit Facts before promoting:

```sh
kitman agent resolve implementer --loop build --fact work.diff.files=1 --fact work.diff.lines=12
kitman agent resolve implementer --loop build --fact tag.complexity=complex
```

When shadow predictions look right, change `"mode"` from `"shadow"` to `"live"` in `complexity.json` and save a new revision:

```sh
kitman classifier set complexity --file complexity.json
```

Changing a Classifier writes a new revision (`rev 2`). Earlier cached entries and stored `run_classifications` rows for `rev 1` are never reused for `rev 2`.

### Inspect what ran and why

After a Run executes, inspect the Task's tags and the StepAttempt's Choice Record:

```sh
kitman classifier tags KIT-42
kitman run explain <run> --step implement
```

`kitman classifier tags` prints the effective tag, deciding stage, flags (`stale`, `shadow`, `redacted`, `tentative=...`), any human correction, and the latest readable model result. `kitman run explain` includes the `classifiers` section with `wait`, `model`, `head`, `input`, and `tentative` provenance.

### Correct a Task tag

If the model or static rule got a Task wrong, apply a human correction:

```sh
kitman classifier correct KIT-42 complexity=complex
```

The correction overrides labels, static rules, and the model stage for `KIT-42`. It also becomes eligible as a few-shot example for future model-stage classifications of similar Tasks when `similar()` is active.

To remove the correction later while keeping its history:

```sh
kitman classifier correct KIT-42 complexity --clear
```

## Inputs and the excerpt budget

A model stage declares a non-empty, unique list of input sources from a closed set. Kitman always renders declared sources in this canonical order with fixed Markdown headings:

| Input source        | Heading               | Contents                                                                              |
| ------------------- | --------------------- | ------------------------------------------------------------------------------------- |
| `task.title`        | `## Task Title`       | The Task title.                                                                       |
| `task.description`  | `## Task Description` | The Task description text.                                                            |
| `plan.ticket`       | `## Plan Ticket`      | Ticket key (when from `plan_ticket`), Promise, Acceptance Criteria, and Out of Scope. |
| `work.paths`        | `## Work Paths`       | Deduplicated, code-point sorted planned and changed file paths.                       |
| `work.diff.stat`    | `## Diff Stat`        | Code-point sorted changed paths with `+added / -removed` counts (no patch text).      |
| `work.diff.excerpt` | `## Diff Excerpt`     | Unified diff patch hunks fetched for the Run's current head SHA.                      |

### Few-shot examples

When a Classifier includes a `human` stage and `similar()` is configured, Kitman also fetches similar Tasks that have valid human-stage tags for the current Classifier revision. It appends them in rank order under `## Examples` before computing the diff excerpt budget:

```text
## Examples
- [<taskId>] <redacted title> => <sorted tags>
```

Similarity scores never decide a tag or branch a rule. Neighbours are attributed references only. On the Task page, the same lookup lists up to five entries under **Similar tagged tasks**.

Examples are omitted when any of these conditions hold:

- The Classifier has no `human` stage.
- The Run has no Task, or no caller actor can be resolved for `similar()`.
- No candidate context window is known.
- No remaining token budget exists after the base text.

### Token estimation and context window resolution

Kitman estimates token usage as UTF-8 bytes divided by 4, rounded up (`Math.ceil(bytes / 4)`). Budgeting uses the smallest known `contextWindow` and smallest known `maxOutputTokens` (default `0`) across the `classifier` Agent's resolved candidates. Currently, `resolveClassifierCandidateWindows` doesn't populate `maxOutputTokens`, so it defaults to `0` at runtime.

To resolve each candidate's context window, Kitman checks two sources in order:

1. The `contextWindow` set on the Model Profile (when an unconditional rule names a Profile).
2. The smallest `contextWindow` reported by any counted online Runner that offers that model (excluding `disabledModels`).

Candidate window resolution reads Kit definitions and **unconditional** Agent Rules only. Conditional rules and `tag.*` rules are excluded.

### Excerpt rules and hashes

Kitman budgets `work.diff.excerpt` into `min(contextWindow) - min(maxOutputTokens) - baseTokens` (with `maxOutputTokens` currently `0` at runtime):

- Only non-binary files with unified `@@ ` hunks are eligible, processed in code-point sorted path order.
- Kitman adds whole hunks only and stops at the first hunk that would exceed the budget.
- Every prompt produces one of three excerpt statuses:
  - `none`: the model stage doesn't declare `work.diff.excerpt`.
  - `included`: at least one whole diff hunk fit and was included.
  - `left_out`: `work.diff.excerpt` was declared, but no candidate context window was known, no diff was available, or no whole hunk fit.

Kitman hashes the rendered text with SHA-256 into two digests:

- `inputHash`: SHA-256 of the final `promptText` (including examples and any included diff hunks).
- `baseInputHash`: SHA-256 of the prompt built without `diffFiles`. It equals `inputHash` when there are no diff files.

When a Classifier declares `work.diff.excerpt` and the Run has a commit SHA head, Step start looks up `run_classifications` by `(runId, classifierId, classifierRevision, headSha, baseInputHash)`, preferring rows whose `excerpt` is not `none`. That way Step start never calls the forge HTTP API.

Kitman never persists `promptText` or diff content in `run_classifications` or `classifier_model_cache`. The shaped prompt lives only in the classification Step's brief.

## Caching per visibility

Kitman caches successful model-stage answers in `classifier_model_cache` and stores per-Run records in `run_classifications`:

- **Cache key:** `(classifierId, classifierRevision, visibilityPartition, inputHash)`.
- **Visibility partition (`visibilityPartition`):**
  - `team:<teamId>` when the Task's Team or the Run's Team is `private`.
  - `workspace:<workspaceId>` otherwise.
- **Per-Run key:** `(runId, classifierId, inputHash)`.

A Workspace Classifier used by a private Team's Task never shares cache entries with other Teams. Editing a Classifier increments `classifierRevision`, so stale-revision cache entries don't satisfy the new revision.

Only valid outcomes are cached:

- Valid `tags` answers are cached (`status: "tags"`).
- Valid `unsure` answers are cached (`status: "unsure"`, keeping any `tentativeTags`).
- `invalid_output` and `step_failed` outcomes are stored as `unknown` on `run_classifications` and are **never** written to `classifier_model_cache`.

If a Run already has a `run_classifications` row for `(runId, classifierId, inputHash)` with a lower `classifierRevision`, Kitman re-evaluates it in place: it checks `classifier_model_cache` for the new revision first, and enqueues a new classification Step only on a cache miss.

## Privacy and isolation

Model-stage classification is built so untrusted Task text, diffs, and secrets stay contained:

- **Where classification runs:** a classification Step requires `ClassifierNeeds` (`{ toolless: true, toollessMode: true }`). Only online Runners eligible for the Task's Team that report `toollessMode: true`, a tool-less adapter for the Harness (`claude` or `pi`), and a host-enforcing SandboxBackend (`srt`, `docker`, or `vm`) can claim it. Runners offering only `host` can't claim classification Steps. The Step runs with `checkout: "none"`, and the workspace is omitted from both `readAllowedPaths` and `writablePaths`.
- **Redaction before budgeting and hashing:** Kitman redacts text before rendering, splitting hunks, counting tokens, and hashing. It runs the Run's secret-value redactor (when available) followed by built-in credential and URL rules (`redactCredentialText`). Full file patches are redacted before splitting into hunks so multi-line secrets stay intact.
- **Excerpt access control:** on `GET /v1/workspaces/:workspaceId/tasks/:taskId/tags`, if a model result had `excerpt: "included"` and the caller lacks `ForgeContentAccess` for either the Task's Team or the Run's Team, Kitman sets `redacted: true` and hides `tags`, `reason`, and `tentativeTags`. Redacted model results are not used to decide the displayed tag.
- **Fenced network:** `toollessNetworkAllowlist` allows outbound connections only to Kitman's API URL, the Run's storage origin (when configured), and the Harness's model provider hosts, minus any host blocked by the Workspace or Team. It excludes package registries, Environment defaults, git hosts, and Workspace, Team, or RepoBinding allowlists. `network: "open"` is refused.
- **Zero tools:** the Step launches with `KITMAN_STEP_TOOLS: "output"`, exposing only Kitman's Output tool for the schema-validated classification JSON. It has no shell, file, or search tools, refuses Questions (`questions: "refuse"`), and leaves steers (`steers: "leave"`).
- **No recursion:** classification Steps (and any tool-less Step) are never routed by `tag.*` Facts (`skipTagFacts: true`). Conditional Agent Rules referencing `tag.*` are skipped without evaluation and recorded in the Choice Record with `skippedReason: "tag_fact_for_classifier"`. Static Classifier entries can't read `tag.*` Facts, and candidate context-window lookup ignores conditional rules.

## `wait auto` and its outcomes

At initial Run admission, Kitman triggers all model-stage Classifiers referenced by Agent Rules of the Run's Owners whose `match.loop` is unset or matches the Run's Loop. That admission call runs without `forges`. On head updates, Kitman passes `skipDiffInputs: true`, so Classifiers declaring `work.diff.stat`, `work.paths`, or `work.diff.excerpt` wait for the background diff stat job.

When a routed Step starts, Kitman checks each referenced model-stage Classifier using `wait auto`:

- It parks the Step (`waitingFor`) **only** while the classification StepAttempt is `running` (actively leased) or `claimable` now by an eligible Runner ahead of the waiting Step in claim order, and only while the waiting Step's `timeoutMillis` budget (when set) hasn't passed.
- Checking `claimable` uses the same eligibility and live-hold rules as a Runner claim, without requiring a free slot.
- When a classification settles, Kitman wakes every waiting StepAttempt parked on it in the same transaction. A background sweep also wakes parked Steps if a classification stops being claimable (for example, after a Harness Hold) or the wait budget expires.
- When a classification isn't waited on (or expires), the Step continues with its model-stage result as `unknown`.

Every evaluated Classifier records its `waitOutcome` in the StepAttempt's Choice Record:

| `waitOutcome` | Meaning                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `cached`      | Reused a completed `run_classifications` row (`tags` or valid `unsure`).                                                              |
| `waited`      | Parked until the classification StepAttempt settled as valid `tags` or valid `unsure`.                                                |
| `not_needed`  | The Classifier has no model stage, or its `human` or `static` stage already decided.                                                  |
| `held`        | Eligible tool-less Runners exist, but live Harness Holds block every candidate choice.                                                |
| `no_runner`   | No eligible online tool-less Runner can claim it, no classification row was enqueued, or it isn't ahead of the waiting Step in order. |
| `failed`      | The classification StepAttempt failed or was canceled, returned `invalid_output`, or ended with `step_failed`.                        |
| `time_budget` | The waiting Step's `timeoutMillis` budget passed before the classification settled.                                                   |

In `kitman run explain`, the **Classifiers** section displays `wait: <waitOutcome>`, `model: <model>`, `head: <headSha>`, `input: <inputHash>`, and `tentative: <tags>` when recorded. The raw Choice Record JSON (`record.classifiers[]`) also stores `exampleIds` when few-shot examples were included.

## Tentative and stale tags

### Tentative tags

When a model stage returns `unsure` or fails schema validation (`invalid_output`), Kitman keeps any candidate tag names extracted from the raw output as `tentativeTags`.

- Tentative tags never satisfy a conditional rule and never change routing.
- On the Task page **Tags** panel, they appear in a `tentative: <tags>` badge.
- In `kitman classifier tags`, they appear as `[tentative=<tag>,<tag>]`.
- In `kitman run explain`, they appear as `tentative: <tags>`.
- Without `ForgeContentAccess`, tentative tags from an `excerpt: "included"` run are hidden.

### Stale tags

When reading a Task's tags, Kitman selects the latest completed (`status` not `pending`) `run_classifications` row per Classifier across Runs of that Task that the caller may read.

That model result is marked `stale: true` (badge **stale**) when either condition holds:

- The Run's current `headRevision` differs from the classification's `headSha` (after SHA normalization).
- The Classifier's current `revision` differs from the classification's `classifierRevision`.

A stale model result stays visible with its `runId`, `headSha`, and `classifierRevision` for debugging, but Kitman ignores it when computing the Task's effective tag and stage.

## Corrections and when they become outdated

Human corrections let you override a Task's tag for any effective Classifier without changing the Task's labels or editing the Classifier.

Every correction is stored in `task_classifier_corrections` as an append-only revision:

- Setting or replacing a correction appends a new revision with `tags`, `classifierRevision`, `by`, and `at`.
- Clearing a correction (`tags: null` or `--clear`) appends a new revision with `tags: null`, preserving prior history.
- Kitman validates new corrections against the Classifier's current closed tag set and cardinality, refusing unknown tags, empty lists, or multiple tags for a `one`-cardinality Classifier.

During evaluation, the `human` stage checks the latest active correction **before** Task labels. If the correction is valid, it decides immediately (`correction_matched`).

### When a correction becomes outdated

A stored correction becomes **outdated** (`outdated: true`) when a later Classifier revision invalidates its tags. For example:

- A tag named by the correction was removed from the Classifier's closed tag set.
- The Classifier's cardinality changed from `many` to `one`, while the correction stores more than one tag.

Kitman keeps outdated corrections in history, shows an **outdated** badge with an explanation on the Task page, and records `correction_outdated` in `reasons`. Evaluation ignores the outdated correction and falls through to valid Task labels, static entries, or the model stage.

### Manage tags and corrections across surfaces

| Action             | CLI                                                           | HTTP endpoint                                         | Code Mode operation   |
| ------------------ | ------------------------------------------------------------- | ----------------------------------------------------- | --------------------- |
| Read Task tags     | `kitman classifier tags <task> [--json]`                      | `GET /v1/workspaces/:workspaceId/tasks/:taskId/tags`  | `classifiers.tags`    |
| Set or replace     | `kitman classifier correct <task> <classifier>=<tag>[,<tag>]` | `POST /v1/workspaces/:workspaceId/tasks/:taskId/tags` | `classifiers.correct` |
| Clear a correction | `kitman classifier correct <task> <classifier> --clear`       | `POST /v1/workspaces/:workspaceId/tasks/:taskId/tags` | `classifiers.correct` |

For `POST /v1/workspaces/:workspaceId/tasks/:taskId/tags`, send `{ "classifier": "<name>", "tags": ["<tag>"] }` to set or replace a correction, or `{ "classifier": "<name>", "tags": null }` to clear it.

In the web app, open any Task page and use the **Tags** panel. Click **Correct** (or **Change**) to pick tags for a Classifier, **Save** to append a new correction revision, or **Clear** to remove the active correction while keeping history.

## Related pages

- [Override](/docs/choose-and-measure-models/override): define Model Profiles, validate them against Runner model lists, and write unconditional Agent Rules.
- [Route](/docs/choose-and-measure-models/route): route Agents by typed Facts, planned file paths, diff stats, static Classifiers, and conditional Agent Rules.
- [See](/docs/choose-and-measure-models/see): inspect Choice Records, **Why this model**, Review finding fates, and Agent performance reports.
- [Compare](/docs/choose-and-measure-models/compare): measure models with Signals, Experiments, anytime-valid verdicts, and shadow-first Classifier agreement Proposals.
- [Finding related work](/docs/finding-related-work): configure Runner-local embedders and `similar()` for few-shot tagged neighbour examples.
