---
title: Route
description: Route Agents by typed Facts, planned file paths, diff stats, static Classifiers, and conditional Agent Rules across the web, CLI, API, and MCP.
---

# Route

Use Facts, static Classifiers, and conditional Agent Rules to choose which model, effort, skills, and instructions an Agent runs with based on what the work is. Everything evaluates in the control plane as schema-validated data, with no regex and no Kit code running at Step start.

This page covers how to inspect Facts, define static Classifiers, write conditional Agent Rules, dry-run resolution with `kitman agent resolve`, and read the resulting receipt with `kitman run explain`. For Model Profiles and unconditional rules, see [Override](/docs/choose-and-measure-models/override). For Choice Records, Review finding fates, and Agent reports, see [See](/docs/choose-and-measure-models/see).

## Fact catalogue

Kitman computes a snapshot of typed Facts once when an agent Step starts. Each Fact holds either a typed known value or `unknown`. Built-in platform Facts cover the Run, Step, Task, and repository, and the `work.*` namespace adds planned paths and diff stats.

### Platform Facts

| Fact            | Type         | Description                                                                                |
| --------------- | ------------ | ------------------------------------------------------------------------------------------ |
| `run.loop`      | `string`     | The Run's Loop ID.                                                                         |
| `run.purpose`   | `string`     | Why the Run was launched (for example, `pm:retry`); `unknown` when unset.                  |
| `run.depth`     | `int`        | Child Run depth (`0` for a top-level Run); `unknown` if a cyclic parent chain is detected. |
| `step.agent`    | `id`         | The Step's Agent ID.                                                                       |
| `step.role`     | `string`     | The Step's role name.                                                                      |
| `step.attempt`  | `int`        | The StepAttempt's 1-based ordinal within its Step.                                         |
| `step.round`    | `int`        | The Step launch's loop round; `unknown` when none was passed.                              |
| `task.type`     | `string`     | The Task Type name; `unknown` when there is no Task or type name.                          |
| `task.labels`   | `string_set` | The Task's label names; `unknown` when there is no Task.                                   |
| `task.team`     | `id`         | The Task's Team ID; `unknown` when there is no Task.                                       |
| `task.priority` | `enum`       | One of `none`, `urgent`, `high`, `medium`, or `low`; `unknown` when there is no Task.      |
| `task.mission`  | `id`         | The Task's Mission ID; `unknown` when absent.                                              |
| `repo.binding`  | `id`         | The Run's RepoBinding ID; `unknown` when absent.                                           |
| `repo.path`     | `path`       | The repository's forge path (`owner/name`); `unknown` when absent.                         |

### Work Facts

| Fact                 | Type       | Description                                                                                                          |
| -------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------- |
| `work.paths.planned` | `path_set` | Literal repository-relative file paths the Task plans to change; `unknown` when none are stored or there is no Task. |
| `work.paths.changed` | `path_set` | Repository-relative paths changed at the Run's current head; `unknown` when the diff stat is missing or incomplete.  |
| `work.diff.lines`    | `int`      | Total lines added plus removed at the Run's current head; `unknown` when the diff stat is missing or incomplete.     |
| `work.diff.files`    | `int`      | Number of files changed at the Run's current head; `unknown` when the diff stat is missing or incomplete.            |

### Tag Facts

Each effective Classifier publishes a Fact named `tag.<name>`. A `one`-cardinality Classifier publishes an `enum` Fact over its closed tag set. A `many`-cardinality Classifier publishes a `string_set` Fact whose values are validated against that closed tag set. Conditional Agent Rules can read `tag.<name>`, while static Classifier entries cannot read any `tag.*` Fact.

Effective Budgets also publish `budget.<name>.*` Facts (`spent`, `remaining`, `spent_share`, `complete`, and `unpriced`). See [Roll out](/docs/choose-and-measure-models/roll-out#budgets-as-facts) for period bounds, Team shadowing, and partial-spend routing.

When a caller lacks repository content access (`ForgeContentAccess`), Kitman redacts Task-derived path Facts (`work.paths.planned` and `work.paths.changed`). `kitman run explain` prints `<count> (paths hidden)`, and `agents.resolve` returns `{ "status": "redacted", "count": <n> }`.

## Predicate operators and `unknown` semantics

A predicate is a JSON object using closed combinators and leaf operators. There is no regular expression matching and no free-text substring matching.

Combinators compose predicates:

- `{ "all": [ ... ] }`: true when every child predicate is true.
- `{ "any": [ ... ] }`: true when at least one child predicate is true.
- `{ "not": <predicate> }`: negates the evaluated result of its child predicate.

Each leaf object names `fact` and exactly one operator allowed for that Fact's type:

| Fact type              | Allowed operators                               |
| ---------------------- | ----------------------------------------------- |
| `string`, `id`, `enum` | `is`, `in`, `unknown`                           |
| `int`, `number`        | `is`, `in`, `lt`, `lte`, `gt`, `gte`, `unknown` |
| `string_set`           | `has`, `hasAny`, `unknown`                      |
| `path`                 | `is`, `in`, `matchesAny`, `unknown`             |
| `path_set`             | `matchesAny`, `unknown`                         |

Operator rules:

- `is`: exact equality (`string` for string/id/enum/path, integer for `int`, finite number for `number`).
- `in`: membership in an array of matching values.
- `has`: membership of a single string in a `string_set`.
- `hasAny`: true when a `string_set` contains at least one listed string.
- `matchesAny`: true when a path or any path in a `path_set` matches at least one non-empty glob pattern.
- `lt`, `lte`, `gt`, `gte`: numeric comparisons against a finite number.
- `unknown`: requires literal `true`.

Glob matching in `matchesAny` supports four wildcards and never compiles a regular expression:

- `**/` (at the start of a pattern or after `/`) matches zero or more full directory segments.
- `**` matches zero or more characters, including `/`.
- `*` matches zero or more characters, excluding `/`.
- `?` matches one character, excluding `/`.

All other characters (such as `.`, `+`, `(`, `)`, `[`, `]`, `^`, `$`, `{`, `}`, `|`, and `\`) match literally.

Unknown is a first-class value:

- Every operator except `{ "fact": "...", "unknown": true }` evaluates to `false` when a Fact is `unknown` or absent.
- `{ "not": p }` negates the boolean result directly, so `{ "not": p }` is `true` when `p` is `false` because its Fact was `unknown`.
- `all` and `any` evaluate every branch without short-circuiting, so explanations always list every Fact read.

## Planned file paths from plans

Plan and File Tasks tickets accept an optional `paths` array so the very first implementation Step can route from expected file paths before any diff exists. When Plan or File Tasks files a ticket as a Task, Kitman stores `paths` as the Task's `plannedPaths`, which feeds `work.paths.planned`.

Each entry in `paths` must follow these rules:

- At most 100 paths per ticket.
- Non-empty, repository-relative file paths (no leading `/`).
- No `..` path segments.
- No trailing `/` (files only, not directories).
- No glob characters (`*`, `?`, `[`, `]`, `{`, `}`).

Leaving `paths` out is valid; `work.paths.planned` is then `unknown`. See [Scope a Task](/docs/scope-tasks) for the ticket shape and [Loop Operations Guide](/docs/loop-operations#plan-ticket-paths) for how Plan preserves them.

## Diff stats and when they are `unknown`

When a Run reaches a commit SHA head (or a non-forked ChangeRequest updates its head for a matching Run), Kitman enqueues a background diff stat job keyed by `(runId, headSha)`. Once the forge answers, the diff stat populates `work.paths.changed`, `work.diff.lines`, and `work.diff.files` at Step start.

All three diff stat Facts are `unknown` whenever any of these conditions hold:

- The Run has no `headRevision`, or its `headRevision` is a non-SHA ref (such as `origin/main` at initial admission).
- No diff stat row is stored yet for the Run's current `(runId, headSha)`.
- The ChangeRequest is from a forked repository.
- The Run has no `repoBindingId`, or no forge connection is available.
- The forge returned no result for the diff request.
- The stored diff stat is marked incomplete (truncated listing, or any file has a `null` `added` or `removed` line count).

Diff stats are frozen with the Step's Fact snapshot when the Step starts. Later attempts of the same Step reuse the frozen snapshot and only refresh `step.attempt`.

## Static Classifiers and labels

A Classifier maps platform and `work.*` Facts into a closed set of tags owned by a Workspace or a Team. Team Classifiers shadow Workspace Classifiers of the same name.

Each Classifier defines:

- `name`: lowercase slug (`^[a-z0-9]+(?:-[a-z0-9]+)*$`, up to 80 characters), unique per Owner. Rules read it as `tag.<name>`.
- `description`: summary of what the Classifier tags (1 to 1,000 characters).
- `cardinality`: `one` (produces one tag string, typed as `enum`) or `many` (produces a sorted unique array of tags, typed as `string_set`).
- `tags`: non-empty list of unique `{ name, description }` entries forming the closed tag set (each tag `description` is 1 to 500 characters).
- `stages`: non-empty, unique ordered list containing `human`, `static`, or both (`human` must come before `static`).

Stages run in order, and the first stage that produces a known tag value decides:

1. **`human` stage:** reads the Task's labels looking for `<classifier>:<tag>`.
   - Labels whose `<tag>` is outside the closed tag set are ignored (`no_valid_labels` if none are valid).
   - When there is no Task, the stage returns `unknown` (`no_task`) and continues to the next stage.
   - For `cardinality: "one"`, one valid label decides (`label_matched`). **Two or more valid `<classifier>:<tag>` labels conflict**: the `human` stage returns `unknown` with reason `conflicting_labels`, so evaluation falls through to `static` (or stays `unknown` if no static entry matches).
   - For `cardinality: "many"`, every valid `<classifier>:<tag>` label combines into a sorted, unique tag set (`label_matched`).
2. **`static` stage:** evaluates ordered `{ when, tags, repoBinding? }` entries over platform and `work.*` Facts.
   - Reading any `tag.*` Fact inside a static entry is refused, so no Classifier can read another Classifier's tags.
   - For `cardinality: "one"`, every entry must name exactly 1 tag from the closed tag set, and the first matching entry wins.
   - For `cardinality: "many"`, every entry must name at least 1 tag from the closed tag set, and all matching entries contribute their tags to the sorted union.
   - When `repoBinding` is set on an entry, it matches only when `repo.binding` equals that ID.

Manage Classifiers from the CLI or in the web app under **Loops → Agents → Classifiers** (`/loops/-/agents?tab=classifiers`):

```sh
kitman classifier list
kitman classifier show area
kitman classifier set area --file area.json
kitman classifier history area
kitman classifier restore area --revision 1
kitman classifier delete area
```

Omit `--team` for Workspace Classifiers, or pass `--team <team>` for a Team Classifier. Every create, update, delete, and restore writes an immutable revision (`created`, `updated`, `deleted`, or `restored`).

Deletion follows ownership rules:

- Deleting a **Workspace** Classifier is refused (`classifier_in_use`) while any Workspace rule references `tag.<name>`, or while a Team rule references it in a Team without an active shadow Classifier of that name.
- Deleting a **Team** Classifier that shadows a Workspace Classifier is allowed and returns `shadowedRules`, naming the Team rules that now read the Workspace Classifier.
- Deleting a **Team** Classifier with no Workspace Classifier of that name is refused while a Team rule references it.

## Conditional rules and resolution order

Add a Fact predicate (`match.facts`) to an Agent Rule to make it conditional. On the CLI, pass `--when '<predicate JSON>'` or `--when @path/to/predicate.json`. Pass `--all-agents` (or omit `match.agent` in the web, API, or MCP) to match every Agent in every Loop.

Every matching rule applies in a fixed order. No rule wins by being more specific; a later field wins.

The following diagram shows the order Kitman applies when resolving a Step's choices:

```mermaid
flowchart LR
  Base["Dynamic routing and Kit Agent"] --> WsUncond["Workspace unconditional rules"]
  WsUncond --> WsCond["Workspace conditional rules"]
  WsCond --> TeamUncond["Team unconditional rules"]
  TeamUncond --> TeamCond["Team conditional rules"]
  TeamCond --> RunOverride["Run override (candidates[0])"]
```

1. **Dynamic routing baseline and Kit Agent:** starts from Kitman's dynamic routing defaults and the Kit's Agent.
2. **Workspace unconditional rules:** applied in `position` order.
3. **Workspace conditional rules:** applied in `position` order.
4. **Team unconditional rules:** applied in `position` order.
5. **Team conditional rules:** applied in `position` order.
6. **Explicit Run override:** when a Run sets `harnessOverride` or `modelOverride`, Kitman collapses `candidates` to `candidates[0]` with `source.kind: "run_override"`.

Kitman validates `tag.*` references in `match.facts` against the Owner's effective Classifiers when you save a rule, checking Classifier existence, operator compatibility with cardinality, and tag membership.

If a conditional rule is considered at Step start, Kitman records it (with `matched: true` or `matched: false`), every Fact read by its predicate, and provenance for every Classifier it evaluated in the attempt's Choice Record.

## Inspect and dry-run routing

### Dry-run with `kitman agent resolve`

Use `kitman agent resolve` to test how an Agent resolves for a Task and optional explicit Facts without creating a Run or writing anything:

```sh
kitman agent resolve implementer --loop build --fact work.paths.planned='["apps/web/app/pages/index.vue"]'
kitman agent resolve implementer --task KIT-42 --fact tag.area=backend
kitman agent resolve implementer --task KIT-42 --fact run.depth=1 --json
```

How `--fact <name>=<value>` parses values:

- Values starting with `[` parse as JSON string arrays (for `string_set`, `path_set`, or `many` `tag.*` Facts).
- `int` and `number` Facts parse as integers or finite numbers.
- `string_set` and `path_set` Facts also accept comma-separated values or repeated `--fact` flags.
- Passing an explicit `tag.<name>` Fact overrides that Classifier's evaluation and reports `stage: "given"`.

The response prints four sections:

- **Candidates:** ordered launch choices with provenance (`Model Profile`, `Agent Rule`, `Kit`, `Model routing`).
- **Rules:** every rule considered, whether it matched, whether it is conditional, and which fields it set.
- **Classifiers:** each evaluated Classifier's revision, cardinality, resulting tags (or `unknown`), and deciding stage (`human`, `static`, or `given`). Stage reasons are included in `--json`, API, MCP, and the web **Try it** panel (default CLI text output omits stage reasons).
- **Facts:** every Fact read, its value (or `redacted` without `ForgeContentAccess`), and its origin (`given`, `task`, or `unknown`).

### Explain a live attempt with `kitman run explain`

After a StepAttempt runs, inspect its Choice Record with `kitman run explain`:

```sh
kitman run explain <run>
kitman run explain <run> --step implement
kitman run explain <run> --json
```

The explanation returns these sections when present:

- **Launched** (`launched`): the chosen Harness, model, and effort (plus any `launchedModelId` or `reportedModel` diffs).
- **Candidates** (`candidates`): the ordered candidate list with provenance.
- **Rules and Profiles** (`rules_and_profiles`): applied rules (including `when` predicates for conditional rules) and expanded Model Profiles.
- **Conditional rules** (`conditional_rules`): every conditional rule considered, whether it matched, its predicate, and the Facts it read.
- **Classifiers** (`classifiers`): evaluated Classifier revisions, tags (or `unknown`), deciding stage, and reasons.
- **Skipped** (`skipped`): skipped candidates with reasons and hold expiry.
- **Facts** (`facts`): every Fact read, with values or `unknown` (and `<count> (paths hidden)` when path Facts are redacted).
- **No Choice Record** (`no_record`): shown for attempts that ran before Choice Records existed.

## Worked example: frontend/design to Opus, backend/systems/devops to Neon

This example routes every Agent in every Loop so `frontend` and `design` work uses Opus, while `backend`, `systems`, and `devops` work uses Neon. It uses one Workspace Classifier (`area`) and two conditional Workspace rules.

### Using the CLI

1. Confirm which models your online Runners offer:

   ```sh
   kitman runner models
   ```

2. Create the `opus` and `neon` Model Profiles:

   ```sh
   kitman profile set opus --harness claude --model opus --effort high
   kitman profile set neon --harness antigravity --model gemini-4-neon --effort medium
   ```

   For Antigravity effort-suffixed model IDs (such as `gemini-4-neon-medium`), omit `--effort`. See [Antigravity effort-suffixed IDs](/docs/choose-and-measure-models/override#antigravity-effort-suffixed-ids).

3. Save the Classifier definition to `area.json`:

   ```json
   {
     "name": "area",
     "description": "Primary product area touched by the change.",
     "cardinality": "one",
     "tags": [
       { "name": "frontend", "description": "Web app UI, Vue components, styles, and pages." },
       { "name": "design", "description": "Design system, tokens, typography, and assets." },
       { "name": "backend", "description": "APIs, application services, schemas, and workers." },
       { "name": "systems", "description": "Runners, sandboxes, engines, and runtime internals." },
       { "name": "devops", "description": "CI, containers, Kubernetes, and infrastructure." }
     ],
     "stages": [
       { "kind": "human" },
       {
         "kind": "static",
         "entries": [
           {
             "when": {
               "any": [
                 { "fact": "work.paths.planned", "matchesAny": ["apps/web/**", "apps/site/**"] },
                 { "fact": "work.paths.changed", "matchesAny": ["apps/web/**", "apps/site/**"] }
               ]
             },
             "tags": ["frontend"]
           },
           {
             "when": {
               "any": [
                 { "fact": "work.paths.planned", "matchesAny": ["packages/ui/**", "design/**"] },
                 { "fact": "work.paths.changed", "matchesAny": ["packages/ui/**", "design/**"] }
               ]
             },
             "tags": ["design"]
           },
           {
             "when": {
               "any": [
                 {
                   "fact": "work.paths.planned",
                   "matchesAny": ["apps/api/**", "packages/application/**", "packages/db/**"]
                 },
                 {
                   "fact": "work.paths.changed",
                   "matchesAny": ["apps/api/**", "packages/application/**", "packages/db/**"]
                 }
               ]
             },
             "tags": ["backend"]
           },
           {
             "when": {
               "any": [
                 { "fact": "work.paths.planned", "matchesAny": ["packages/runner/**", "apps/runner/**"] },
                 { "fact": "work.paths.changed", "matchesAny": ["packages/runner/**", "apps/runner/**"] }
               ]
             },
             "tags": ["systems"]
           },
           {
             "when": {
               "any": [
                 {
                   "fact": "work.paths.planned",
                   "matchesAny": ["deploy/**", ".github/**", ".gitlab-ci.yml", "Dockerfile*"]
                 },
                 {
                   "fact": "work.paths.changed",
                   "matchesAny": ["deploy/**", ".github/**", ".gitlab-ci.yml", "Dockerfile*"]
                 }
               ]
             },
             "tags": ["devops"]
           }
         ]
       }
     ]
   }
   ```

4. Upload the Classifier and inspect it:

   ```sh
   kitman classifier set area --file area.json
   kitman classifier show area
   ```

5. Add two conditional Workspace rules that apply to every Agent in every Loop:

   ```sh
   kitman agent set --all-agents --when '{"fact":"tag.area","in":["frontend","design"]}' --profile opus
   kitman agent set --all-agents --when '{"fact":"tag.area","in":["backend","systems","devops"]}' --profile neon
   ```

6. Verify the rules and dry-run resolve both paths:

   ```sh
   kitman agent rules
   kitman agent resolve implementer --loop build --fact work.paths.planned='["apps/web/app/pages/index.vue"]'
   kitman agent resolve implementer --loop build --fact work.paths.planned='["apps/api/src/index.ts"]'
   ```

   The first command resolves `area` to `frontend` via `static` and selects `opus`. The second resolves `area` to `backend` via `static` and selects `neon`.

   To test a human label override (or a conflicting-label fallback), pass `task.labels`:

   ```sh
   kitman agent resolve implementer --loop build --fact task.labels='["area:design"]'
   kitman agent resolve implementer --loop build --fact task.labels='["area:frontend","area:backend"]' --fact work.paths.planned='["deploy/kubernetes/runner.yaml"]'
   ```

   In the first command, `area:design` wins in the `human` stage and selects `opus`. In the second, the conflicting labels cause the `human` stage to return `unknown` (`conflicting_labels`), so evaluation falls through to `static`, tags `devops`, and selects `neon`.

7. After a real Run executes, inspect what ran and why:

   ```sh
   kitman run explain <run> --step implement
   ```

To remove the example rules and Classifier later:

```sh
kitman agent unset --all-agents --when '{"fact":"tag.area","in":["frontend","design"]}'
kitman agent unset --all-agents --when '{"fact":"tag.area","in":["backend","systems","devops"]}'
kitman classifier delete area
```

### Using the web app

1. Open **Loops → Agents** (`/loops/-/agents`) and select the **Profiles** tab (`?tab=profiles`).
2. Click **New profile**, create `opus` (`claude`, model `opus`, effort `high`), and click **Save profile**.
3. Click **New profile** again, create `neon` (`antigravity`, model `gemini-4-neon`, effort `medium`), and click **Save profile**.
4. Select the **Classifiers** tab (`?tab=classifiers`) and click **New classifier**.
5. Enter **Name** `area`, select **Cardinality** `one`, and enter a **Description**.
6. Click **Add tag** to add `frontend`, `design`, `backend`, `systems`, and `devops` with one-line descriptions.
7. Keep **Check human Task labels (`area:<tag>`) before static entries** checked.
8. Click **Add entry** for each area, build its condition over `work.paths.planned` or `work.paths.changed` with `matchesAny`, select **Assign tag**, and click **Create Classifier**.
9. Select the **Rules** tab (`?tab=rules`) and click **New rule**.
10. Leave **Agents**, **Role**, and **Loop** blank to match every Agent in every Loop.
11. Under **When**, click **Add condition**, pick `tag.area`, operator `in`, and select `frontend` and `design`.
12. Click **Add profile**, pick `opus`, and click **Create rule**.
13. Repeat steps 9 through 12 for `backend`, `systems`, and `devops` pointing to `neon`.
14. Select the **Agents** tab (`?tab=agents`), open an Agent (for example, `/loops/-/agents/implementer`), and scroll to **Try it**.
15. Pick a **Task (optional)** or click **Add fact** to enter `work.paths.planned` or `task.labels`, then click **Try it**. Inspect **Resolved candidates**, **Rules**, **Classifiers**, and **Facts**.

### API and MCP (Code Mode) parity

Every Classifier, rule, dry-run resolve, and explanation action is available over HTTP and in Code Mode MCP with the same authorization rules:

| Action              | HTTP endpoint                                                  | Code Mode operation   |
| ------------------- | -------------------------------------------------------------- | --------------------- |
| List Classifiers    | `GET /v1/workspaces/:workspaceId/classifiers`                  | `classifiers.list`    |
| Show Classifier     | `GET /v1/workspaces/:workspaceId/classifiers/:name`            | `classifiers.show`    |
| Create Classifier   | `POST /v1/workspaces/:workspaceId/classifiers`                 | `classifiers.create`  |
| Update Classifier   | `PATCH /v1/workspaces/:workspaceId/classifiers/:name`          | `classifiers.update`  |
| Delete Classifier   | `DELETE /v1/workspaces/:workspaceId/classifiers/:name`         | `classifiers.delete`  |
| Classifier history  | `GET /v1/workspaces/:workspaceId/classifiers/:name/history`    | `classifiers.history` |
| Restore Classifier  | `POST /v1/workspaces/:workspaceId/classifiers/:name/restore`   | `classifiers.restore` |
| List Agent Rules    | `GET /v1/workspaces/:workspaceId/agent-rules`                  | `agentRules.list`     |
| Show Agent Rule     | `GET /v1/workspaces/:workspaceId/agent-rules/:ruleId`          | `agentRules.show`     |
| Create Agent Rule   | `POST /v1/workspaces/:workspaceId/agent-rules`                 | `agentRules.create`   |
| Update Agent Rule   | `PATCH /v1/workspaces/:workspaceId/agent-rules/:ruleId`        | `agentRules.update`   |
| Delete Agent Rule   | `DELETE /v1/workspaces/:workspaceId/agent-rules/:ruleId`       | `agentRules.delete`   |
| Reorder Agent Rules | `POST /v1/workspaces/:workspaceId/agent-rules/reorder`         | `agentRules.reorder`  |
| Agent Rule history  | `GET /v1/workspaces/:workspaceId/agent-rules/:ruleId/history`  | `agentRules.history`  |
| Restore Agent Rule  | `POST /v1/workspaces/:workspaceId/agent-rules/:ruleId/restore` | `agentRules.restore`  |
| Dry-run resolve     | `POST /v1/workspaces/:workspaceId/agents/resolve`              | `agents.resolve`      |
| Explain attempt     | `GET /v1/choices/:attemptId/explain`                           | `choices.explain`     |

Team-scoped calls pass `teamId` in the query string (for `GET`/`DELETE`) or JSON body (for `POST`/`PATCH`).

## Related pages

- [Override](/docs/choose-and-measure-models/override): define Model Profiles, validate them against Runner model lists, and write unconditional Agent Rules.
- [Dynamic tags](/docs/choose-and-measure-models/dynamic-tags): add Classifier model stages, excerpt budgets, visibility caching, privacy fences, `wait auto`, and corrections.
- [See](/docs/choose-and-measure-models/see): inspect Choice Records, **Why this model**, Review finding fates, and Agent performance reports.
- [Compare](/docs/choose-and-measure-models/compare): measure models with Signals, Experiments, anytime-valid verdicts, and Proposals.
- [Scope a Task](/docs/scope-tasks): write plan tickets with `domain`, `paths`, `promise`, and `outOfScope`.
- [Agents](/docs/teach/agents): extend Agents, set house rules, and declare `fallbacks` in a Kit.
