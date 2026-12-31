---
title: Finding related work
description: Configure Runner-local embedders, choose a Workspace Embedder space, understand privacy routes and opt-out, and use similar() and duplicate suggestions.
---

# Finding related work

Kitman finds related work by words using PostgreSQL full-text search. To find work that says the same thing in different words, a Runner can compute embeddings and report an **Embedder space** for your Workspace to select.

Every install, cloud or self-hosted, starts at `none`. Until you configure an embedder on a Runner and select its space for your Workspace, search runs in `lexical_only` mode.

## How privacy and storage work

Runners compute all embeddings. The Kitman control plane holds no embeddings provider keys, accepts no provider Secrets for embedding, and makes no outbound embeddings calls.

- **Vectors only.** The `context_embeddings` table stores `workspace_id`, `owner_team_id`, the source reference, a content hash, `embedder_id` (a foreign key to `embedders.id`, which holds `space_key`), and the vector. It never stores source text or copied permissions.
- **Live authorization.** `owner_team_id` is only an index pre-filter with pgvector iterative scan (`relaxed_order`). Every hit is re-read and authorized against its live source under the caller's access context.
- **Deletion cascades.** Deleting a source, its Team, or its Workspace deletes its stored vectors.
- **Exports omit vectors.** Workspace exports leave vectors out and record `{ category: "embeddings", reason: "derived" }`. Vectors are recomputed from their sources.
- **No thresholds or scores.** `similar()` never returns a similarity score or distance. Nothing in Kitman branches on a similarity number.

The following diagram shows how indexing and query embedding flow between Kitman and your Runners:

```mermaid
flowchart LR
  Source["Source change or query text"] --> Queue["Embedding Work Unit (no Run slot)"]
  Queue --> Runner["Capable Runner embedding lane"]
  Runner --> Endpoint["Local engine or configured provider"]
  Endpoint --> Runner
  Runner --> Store["Vector only (context_embeddings)"]
```

## Configure embedders on a Runner

Embedder configuration stays local to each Runner. Set `KITMAN_RUNNER_EMBEDDERS_FILE` to the path of a JSON file containing an array of embedder entries. Each entry uses an OpenAI-compatible `/v1/embeddings` API.

| Field       | Required | Meaning                                                                                                |
| ----------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `label`     | Yes      | A local display name for your config file. It is not part of the space identity.                       |
| `endpoint`  | Yes      | Base URL or `/v1/embeddings` URL using `http` or `https`, with no embedded credentials.                |
| `model`     | Yes      | Model identifier sent in the request body.                                                             |
| `revision`  | Yes      | Exact model or weights revision. Entries without a `revision` are rejected so vectors stay compatible. |
| `maxInputs` | Yes      | Positive integer capping how many inputs the Runner sends in one request.                              |
| `apiKeyEnv` | No       | Name of a Runner-local environment variable sent as `Authorization: Bearer <value>`.                   |

The Runner normalizes each `endpoint` URL:

- A path ending in `/embeddings` is kept as written.
- A path ending in `/v1` gets `/embeddings` appended.
- Any other path gets `/v1/embeddings` appended.

### Example embedders file

This example configures three local engines (Ollama, Hugging Face Text Embeddings Inference, and llama.cpp) and one remote provider whose key lives in the Runner's environment:

```json [embedders.json]
[
  {
    "label": "ollama-local",
    "endpoint": "http://127.0.0.1:11434",
    "model": "nomic-embed-text",
    "revision": "v1.5",
    "maxInputs": 32
  },
  {
    "label": "tei-local",
    "endpoint": "http://localhost:8080",
    "model": "BAAI/bge-m3",
    "revision": "2024-05",
    "maxInputs": 16
  },
  {
    "label": "llamacpp-local",
    "endpoint": "http://127.0.0.1:8081/v1",
    "model": "bge-small-en-v1.5",
    "revision": "q8_0",
    "maxInputs": 16
  },
  {
    "label": "remote-openai-compatible",
    "endpoint": "https://api.example.com/v1",
    "model": "text-embedding-3-small",
    "revision": "2024-01-25",
    "maxInputs": 64,
    "apiKeyEnv": "EMBEDDINGS_API_KEY"
  }
]
```

Entries are validated independently, so one invalid entry does not drop the others. When an entry references `apiKeyEnv`, set that variable in the Runner's environment before starting the Runner; if the variable is missing or blank, the Runner reports the entry as `unavailable`.

### Embedding lane concurrency

Embedding Work Units run in a dedicated lane beside Run lanes. They take no `io`, `compute`, or `exclusive` Run capacity slot, so backfills and queries do not displace Runs or Builds.

Set `KITMAN_RUNNER_EMBEDDING_CONCURRENCY` to a positive integer to run multiple embedding units at once on a Runner. The default is `1`. Invalid or non-positive values fall back to `1`.

### Probes, space identity, and routes

On startup, the Runner sends one fixed probe string (`"kitman embedder probe"`) to each valid entry with a 10-second timeout to learn its vector `dimensions`:

- Responses with zero dimensions or more than `4000` dimensions are marked `unavailable`, because pgvector HNSW indexes on `halfvec` support at most 4,000 dimensions.
- The canonical `spaceKey` is the SHA-256 hex digest of `{"model","revision","dimensions"}`. Two Runners that report the same `model`, `revision`, and `dimensions` share the same Embedder space, even with different labels or owners.
- Loopback hosts (`localhost`, `127.*`, `::1`, and `*.localhost`) report route kind `runner_host` (**on the Runner's host**).
- All other hosts report route kind `network` (**sent to `<host>`**), using only the lowercase bare hostname without scheme, port, path, query, or credentials.

To inspect what each replica of a Runner reports, open the Runner's page in the web under **Embedders**, or run:

```sh
kitman runner embedders my-runner
```

The API exposes the same report at `GET /v1/runners/:runnerId/embedders` (SDK: `listRunnerEmbedders(runnerId)`).

## Select an Embedder space for your Workspace

An Embedder is a Workspace setting, not a Model Profile or a per-Step option. Only Workspace owners and admins can change it; members can read it.

1. Open **Settings → Finding related work**.
2. Review the reported spaces, their online Runner counts, and their routes.
3. Select a reported space, or select **None** to stop embedding and keep search lexical only.
4. Click **Save embedder**.

You can also view or change the selection from the CLI:

```sh
kitman embedder show
kitman embedder set none
```

Replace `none` with a 64-character `spaceKey` from `kitman embedder show` to select a space.

- **API:** `GET /v1/workspaces/:workspaceId/embedder` and `PUT /v1/workspaces/:workspaceId/embedder` with `{ "spaceKey": "<hex>" }` or `{ "spaceKey": null }`.
- **SDK:** `getWorkspaceEmbedder(workspaceId)` (`workspaces.embedder.get`) and `setWorkspaceEmbedder(workspaceId, { spaceKey })` (`workspaces.embedder.set`).

## What is sent and along which routes

When a Workspace selects an Embedder space, **Settings → Finding related work** displays a **Where text goes** section. Each Team's settings page displays the same disclosure narrowed to Runners that may serve that Team.

The disclosure lists:

- **Source kinds** that the active worker registry enqueues.
- **Search queries:** when a space is selected, text typed into search is sent to embed the query. The control plane clears query text from the Work Unit once the unit settles, expires, or is canceled, and clears the ephemeral result vector after reading it.
- **Reporting Runner routes:** each Runner's online state and whether text stays on the Runner's host or is sent to a named host.
- **Opted-out Private Teams** that you are allowed to see.

The shipped embedding source kinds are:

| Source kind       | What text is sent                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `task`            | Title and Promise, Markdown sections of the description, and acceptance criteria.                                                                                                          |
| `memory`          | Content of accepted Memory records only (fail-closed on private subjects).                                                                                                                 |
| `decision`        | Title (with status), decision text, rationale, alternatives, and consequences.                                                                                                             |
| `run_output`      | Title and Markdown sections of allowed Run artifact kinds only: `summary`, `research_report`, `investigation_conclusion`, `plan_spec`, `release_notes`, `tidy_report`, and `sweep_report`. |
| `review_finding`  | Detail text of each `data.findings` entry in `review-findings` artifacts.                                                                                                                  |
| `kitman_feedback` | Person-entered `text` only in the configured destination Workspace and Team (`KITMAN_FEEDBACK_WORKSPACE_ID` and `KITMAN_FEEDBACK_TEAM_ID`). Agent bugs without `text` are skipped.         |

Raw Transcripts and the `transcripts` Run artifact kind are never embedded.

## Private Team opt-out

A Private Team can opt out of embedding and stay `lexical_only`, even while the rest of the Workspace uses an Embedder space. Only a human member of that Team can change its opt-out setting.

In the web app, open the Private Team's general settings and toggle **Embed this Private Team's text** under **Finding related work**. From the CLI:

```sh
kitman team embedder platform off
kitman team embedder platform on
```

- **API:** `GET /v1/workspaces/:workspaceId/teams/:teamId/embedder` and `PUT /v1/workspaces/:workspaceId/teams/:teamId/embedder` with `{ "optedOut": true }` or `{ "optedOut": false }`.
- **SDK:** `getTeamEmbedder(workspaceId, teamId)` and `setTeamEmbedder(workspaceId, teamId, { optedOut })`.

Opting out applies across claim, lease, settlement, and query:

- New sends for the Team stop immediately.
- Stored vectors and source statuses for the Team are deleted.
- Queued and leased embedding Work Units for the Team are canceled.
- Queries for the Team return `lexical_only` with reason `opted_out`, even for Team members.

::note

Switching off stops new sends, and text already sent to a route before the switch is outside Kitman's reach.

::

Switching embedding back on enqueues the Team's eligible sources again.

## Offline behavior

When no capable Runner is online for the selected Embedder space (or able to serve the source's Team):

- **Writes wait queued.** Source edits coalesce into one `embedding_sources` row keyed by `(embedder_id, source_type, source_id)` carrying only the source reference. At claim time, embedding `work_units` batch eligible rows sharing the same `embedderId` and `ownerTeamId`, so sources from different Teams are never mixed in one unit. Indexing resumes when a capable Runner returns online.
- **Text search falls back to words.** `similar({ to: { text } })` checks for an online eligible Runner before enqueuing. If none is online, it returns `lexical_only` with reason `no_runner`. If an online Runner does not finish within 5 seconds, Kitman cancels the query unit and returns `lexical_only` with reason `timed_out`.
- **Lookups from a source keep working.** `similar({ to: { kind, id } })` uses the source's already-stored vectors in PostgreSQL, so it stays `hybrid` with no Runner online when vectors already exist for the active Embedder space and neither the requested Team scope nor the seed source's Team is opted out (otherwise it returns `lexical_only`).

## Status, usage, failures, and retry

View operational status, daily usage, and failed sources under **Settings → Finding related work → Embedding status & usage**, or from the CLI.

### Status

```sh
kitman embedder status
```

`GET /v1/workspaces/:workspaceId/embedder/status` (SDK: `getWorkspaceEmbedderStatus(workspaceId)`) reports the `active` and any `backfilling` Embedder with:

- Online Runner count and `runnerStatus` (`online` or `no_runner_online`).
- Source counts across `pending`, `active`, `stale`, and `failed`, plus a breakdown by source kind.
- Per-kind enumeration progress: `pending`, `in_progress`, or `completed`.

Counts include only Workspace-owned sources and sources in Teams you can read. Private Teams you are not a member of contribute zero.

### Usage

```sh
kitman embedder usage --since 2026-12-01
```

`GET /v1/workspaces/:workspaceId/embedder/usage` (SDK: `getWorkspaceEmbedderUsage(workspaceId, { since })`) aggregates `requests`, `inputTokens`, and `unreportedRequests` per UTC day and purpose (`index` or `query`). Omit `--since` to read all recorded days.

Kitman does not invent embedding prices, so `cost` is always `unknown`.

### Failures and retry

On the Runner, transient and input errors are handled before reporting back:

- **Rate limits (HTTP `429`).** The unit completes with error code `rate_limited`. The Runner pauses claims for that space until the `Retry-After` header elapses, or uses exponential backoff starting at 5 seconds up to 300 seconds.
- **Oversized batches (HTTP `413`, or `400`/`422` limit errors).** The Runner recursively halves the batch. When a single slice is still too large, that source is refused with error code `too_large` without failing other sources in the batch.
- **Unavailable endpoints.** Timeouts (30 seconds per request), `401`/`403` responses, invalid JSON or payloads, and dimension mismatches mark the space `unavailable` on the Runner and report the sanitized reason in the next heartbeat. Secrets, bearer tokens, URLs, file paths, and input text are stripped from error reasons.

List readable failed sources grouped by kind:

```sh
kitman embedder failed
```

Retry one failed source that you can read, or retry every failed source in the Workspace (owners and admins only):

```sh
kitman embedder retry task:01a24bdb-0dcb-7686-9a3a-1326da9e0995
kitman embedder retry
```

Retrying calls `POST /v1/workspaces/:workspaceId/embedder/retry` (SDK: `retryWorkspaceEmbedder(workspaceId, input)`). It re-queues eligible sources as `pending` with a new generation, removes sources that are no longer eligible, and returns `{ requeued, removed, skipped }`. In the web app, click **Retry** beside one source or **Retry all failed**.

## Blue/green switching

Changing the Workspace setting from one Embedder space to another runs a blue/green swap so search stays available while the new space backfills.

The following diagram shows how the active and backfilling Embedders transition during a switch:

```mermaid
flowchart LR
  OldActive["Old space (active)"] -->|"Serves queries"| Search["similar()"]
  NewBackfill["New space (backfilling)"] --> Enum["Build HNSW index & enumerate"]
  Enum --> Drain["Queue drains (failed allowed)"]
  Drain --> Swap["Atomic swap"]
  Swap --> NewActive["New space (active)"]
  Swap --> Retired["Old space (retired) -> drop index & delete"]
```

1. Selecting a new `spaceKey` creates a `backfilling` Embedder alongside the current `active` Embedder.
2. The worker creates the partial HNSW `halfvec` index for the new Embedder and enumerates each registered enumerable kind in pages (up to 50 pages per kind per worker pass).
3. Queries keep comparing vectors only inside the old `active` Embedder. Vectors from two spaces are never compared.
4. Once every enumerable kind completes enumeration and no source is `pending`, `stale`, or leased (`failed` sources do not hold the swap), Kitman atomically promotes the new Embedder to `active` and marks the old one `retired`.
5. The worker drops the retired Embedder's HNSW index outside a transaction and deletes its row, cascading its vectors, source statuses, enumeration records, and usage rows.

Selecting `none` stops embedding and switches reads to `lexical_only` with reason `no_embedder`.

## Find related work with `similar()`

API, SDK, MCP, CLI, web views, and Loop programs all call the same `similar()` query.

It runs full-text and vector legs separately up to a fixed depth of `160` (`2 * 50 + 60`) authorized hits per leg. It then fuses both ranked lists with Reciprocal Rank Fusion (RRF) at `k = 60`, where `k` weights rank positions and is not a cutoff.

Each hit is authorized live under the caller's `ActorContext` (a delegated agent sees what its person sees, and an autonomous Step sees what its grant and Owner chain allow). Every returned item carries `kind`, `id`, `title`, `owner`, `link`, `matchedBy` (`lexical`, `vector`, or `both`), and `rank` — never a similarity score or distance.

### Request shape

| Field    | Required | Meaning                                                                                                          |
| -------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `scope`  | Yes      | `"workspace"` or `{ "teamId": "<id>" }`.                                                                         |
| `to`     | Yes      | `{ "kind": "<kind>", "id": "<id>" }` or `{ "text": "<words>" }`.                                                 |
| `kinds`  | Yes      | Unique non-empty array from `task`, `memory`, `decision`, `run_output`, `review_finding`, and `kitman_feedback`. |
| `filter` | No       | Optional `{ repoBindingId?, excludeRootRunId? }` supported only for `review_finding`.                            |
| `limit`  | No       | Integer from `1` to `50`. Default is `24`.                                                                       |
| `cursor` | No       | Signed continuation cursor. Returns HTTP `409` (`cursor_expired`) if the Embedder or mode changes.               |

### Modes and `lexicalReason`

Every response reports `mode: "hybrid"` or `mode: "lexical_only"`. When `mode` is `lexical_only`, `lexicalReason` explains why:

| `lexicalReason` | Meaning                                                                          |
| --------------- | -------------------------------------------------------------------------------- |
| `no_embedder`   | The Workspace Embedder setting is `none`.                                        |
| `no_vectors`    | The seed source has no stored vectors for the active Embedder space yet.         |
| `opted_out`     | The requested Team scope or the seed source's Team is an opted-out Private Team. |
| `no_runner`     | No online eligible Runner can embed the query text right now.                    |
| `timed_out`     | An online Runner did not complete the query embedding within 5 seconds.          |

### Across every surface

- **API:** `POST /v1/workspaces/:workspaceId/similar`.
- **SDK:** `findSimilar(workspaceId, input)` (namespace: `similar.find`).
- **MCP (Code Mode):** `await kitman.similar.find({ workspaceId, input })`.
- **CLI:**

```sh
kitman similar KIT-42
kitman similar decision:dec-1 --kinds task,decision --limit 10
kitman similar --text "runner sandbox timeout" --team platform
```

- **Web:** the global search palette, the **Related** section on Tasks, Memory, and Decisions, and similar items on Feedback. When falling back, the UI shows **Found by words only**.

### In Loop programs

Loops call `similar()` through the `similar` host step exported by `@kitman-sh/sdk/loop`:

```ts
import * as Effect from 'effect/Effect'
import { similar } from '@kitman-sh/sdk/loop'

export const findRelatedTasks = (teamId: string, taskId: string) =>
  Effect.gen(function* () {
    const found = yield* similar('find-related-tasks', {
      scope: { teamId },
      to: { kind: 'task', id: taskId },
      kinds: ['task']
    })

    return found
  })
```

Each call is journaled under `similar/<stepName>`, so replay returns the recorded page without running `similar()` again. It runs as a delegated agent acting for the Run's person.

Two companion host steps build on `similar` inside the same Run:

- `findingFates` resolves fates (`dismissed`, `fixed`, `open`, `unknown`, or `not-found`) for `review_finding` references returned by a `similar` step of the same Run.
- `suggestRelations` records judged duplicate or related suggestions for candidate Tasks returned by a `similar` step of the same Run.

Both refuse any reference or candidate that was not returned by a `similar` step of that Run.

## Duplicate suggestions and the `dedupe` Loop

Tasks show a **Possibly the same work** section combining `similar()` Task candidates and open judge suggestions (excluding `accepted` and `dismissed` rows). Both Tasks are re-read under the caller's live permissions.

List suggestions from the CLI:

```sh
kitman task suggestions KIT-42 --limit 5
```

- **API:**
  - `GET /v1/workspaces/:workspaceId/tasks/:taskId/suggestions?limit=<1..50>`
  - `POST /v1/workspaces/:workspaceId/tasks/:taskId/suggestions/:candidateTaskId/accept` with `{ "kind": "duplicate" | "related", "personsWords"?: "..." }`
  - `POST /v1/workspaces/:workspaceId/tasks/:taskId/suggestions/:candidateTaskId/dismiss` with optional `{ "personsWords": "..." }`
- **SDK:** `teamTasks.suggestions.list`, `teamTasks.suggestions.accept`, and `teamTasks.suggestions.dismiss`.

Only a person, or their own delegated agent supplying `personsWords`, can accept or dismiss a suggestion. Autonomous Step actors cannot. Accepting creates a `duplicate` or `related` Task relation without changing either Task's state, and nothing is ever merged or moved automatically.

### The opt-in `dedupe` Loop

The [`dedupe`](/docs/loops/dedupe) Loop is off by default. Turn it on per Team under **Loops → Dedupe**, or from the CLI:

```sh
kitman loop when dedupe task.created on
kitman loop when dedupe task.state_changed on
```

It runs when a Task is created in Triage or moves into Triage from another category. It calls `similar` scoped to the Task's Team (`kinds: ['task']`), runs `dedupe-judge` with an output schema restricted strictly to the returned candidate Task IDs and verdicts (`duplicate_of`, `related`, or `distinct`), and records suggestions with `source: 'run'` via `suggestRelations`.

It never modifies any Task, relation, or state. Existing `accepted` or `dismissed` suggestion rows keep their state and fields and are never reopened.

## Next steps

- [Dedupe Loop reference](/docs/loops/dedupe) for exact inputs, outputs, and triggers.
- [Kitman CLI](/docs/cli#find-related-work) for terminal commands and options.
- [Runner Operations Guide](/docs/runner-operations) for Runner health, leases, and settings.
