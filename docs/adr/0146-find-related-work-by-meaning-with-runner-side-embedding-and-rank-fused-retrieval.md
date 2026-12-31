# Find related work by meaning with Runner-side embedding and rank-fused retrieval

- Status: Accepted
- Date: 2026-12-30
- Task: KIT-865
- Supersedes: the draft control-plane embedding proposal in PR #18 (KIT-783)
- Amends: the ContextPack entry in [CONTEXT.md](../../CONTEXT.md#contextpack) (embeddings found candidates only in principle; this decides how)

## Context

Kitman finds related work only by words: Postgres full-text search over Run artifacts and `ILIKE` over names. A Task, Memory, Decision, Review finding, Run output, or doc that says the same thing in other words is missed. Five consumers need the same answer to "what is related to this?": search, duplicate finding (Tasks, Kitman Feedback, Review findings), ContextPack candidates, the PM shaping Missions, and model selection (few-shot examples for a Classifier's model stage, neighbour context for S5 bandits in the Mission "Choose and measure agent models").

pgvector 0.8.7 is installed in every database Kitman runs on (`pgvector/pgvector:0.8.7-pg18` in production, `0.8.7-pg16` in CI). A `context_embeddings` table exists from an early migration: a fixed `vector(1536)`, a copy of the source text in `content_text`, and a copied `visibility`. No code writes or reads it, and nothing computes embeddings.

Four forces shape the design. Private Team data must not leak through a second copy or a second permission path ([ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md)). The control plane should not hold embeddings provider keys or call an embeddings provider with Workspace text. Kitman ships no thresholds, so no feature may act on a similarity number. And Kitman runs on one small node, so a backfill must not starve interactive work.

PR #18 (`KIT-783`) proposed control-plane embedding with a managed default on Kitman's cloud, Workspace provider Secrets, and shared Kit doc rows. This decision supersedes that draft proposal: embedding runs on Runners instead, and every install starts at `none`.

## Decision

1. **Runners embed; the control plane never calls an embeddings provider and holds no embeddings key.** A Runner's owner configures its embedders on the Runner: a local engine, their own provider key, or a self-hosted endpoint. Every credential and endpoint configuration stays Runner-local. The Runner reports each configured embedder to the control plane as an `Embedder space` with its `model`, `revision`, `dimensions`, and `route` (on the Runner's host or sent to a named host). The control plane holds no embeddings key, accepts no Workspace provider Secret for embedding, and makes no outbound embeddings calls.

2. **An `Embedder space` is identified by `(model, revision, dimensions)`.** Two reports with the same `model`, `revision`, and `dimensions` describe the same vector space, even across different Runners or Runner owners. A report without a `revision` is refused, because an unversioned model name cannot guarantee compatible vectors. The name a Runner owner gives an entry is a label only and is not part of its identity. Vectors from two spaces are never compared.

3. **The Workspace setting selects one reported space or `none`.** The Embedder is a Workspace setting, not a Model Profile and not chosen per Step. It selects one reported `Embedder space` or `none`, and tracks its state (`active | backfilling | unavailable`). Every install, cloud or self-hosted, starts at `none`. There is no mode managed by Kitman.

4. **Indexing and query embedding are Work Units outside any Run.** Both indexing and text-query embedding are queued as Work Units outside any Run, claimed only by Runners that report the selected `Embedder space` and may serve the source's Team (or, for Workspace-owned sources, a Runner with access to all Teams under [ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md)). Each indexing Work Unit holds sources of one effective Team, or only Workspace-owned sources; sources from different Teams are never mixed in one unit. Embedding Work Units take no Run capacity slot (`io`, `compute`, or `exclusive`), so backfills and queries do not displace Runs or Builds. Fairness across Workspaces lives in the shared claim order.

   A source change enqueues one coalescing unit carrying only the source reference per `(Workspace, source type, source id, Embedder space)`, folding rapid edits into one job without a debounce interval. The Runner embeds the source's current content and skips it when the content hash, which includes the slicer version, is unchanged. Each source has a status: `pending`, `active`, `stale`, or `failed`. Tokens are recorded per Workspace and `Embedder space`. Cost stays unknown until the price catalogue prices the model, because Kitman invents no prices.

5. **Storage, privacy, retrieval, and safety rules.**
   - **Vectors only, never text, and never a copied permission.** `context_embeddings` keeps `workspace_id`, `owner_team_id` (null for Workspace-owned sources, changed in the same transaction as an Owner transfer), the source reference, a content hash, the `Embedder space` identity, and the vector. Text is read live from its source. `owner_team_id` is only an index pre-filter. Every hit is authorized again against its source when it is read, and the source wins.
   - **One table, untyped `halfvec`, one partial HNSW index per Embedder, iterative scan.** Each index is an expression index over `embedding::halfvec(N)` with `halfvec_cosine_ops`, `WHERE embedder_id = …` (the row key for an `Embedder space`). Queries use pgvector's iterative index scan, so the Owner pre-filter keeps recall. There is no fixed dimension and no table per Embedder. HNSW on `halfvec` indexes up to 4000 dimensions, so a reported space with more than 4000 dimensions is refused.
   - **Changing the Embedder is blue/green.** The new `Embedder space` backfills while the old one serves. The swap is atomic, then the old vectors and index are dropped. A query compares only vectors of one `Embedder space`.
   - **Curated sources only, deleted with source, Team, and Workspace.** Sources in v1 are Tasks (title, description, acceptance criteria, Promise), accepted Memory, Decisions, Review findings, Run outputs and summaries, and docs. Raw Transcripts and the `'transcripts'` Run artifact kind are never embedded. Deleting a source, its Team, or its Workspace deletes its vectors, because a vector can be inverted back toward its text.
   - **Exports omit vectors with a `'derived'` omission.** Exports leave vectors out and record a `'derived'` omission; vectors are recomputed from their sources.
   - **Docs are stored per Workspace, with no shared rows.** Each Workspace embeds and stores the docs of its installed Kits as its own rows. There are no shared doc rows across Workspaces.
   - **Settings disclose Runner routes and Private Teams can opt out.** Workspace settings name which kinds of text are embedded and list each reporting Runner's `route` (on the Runner's host or sent to a named host). A Private Team's settings show the same disclosure, and the Team can opt out to lexical only. That opt-out covers claim, lease, settlement, and query.
   - **One query, `similar()`, everywhere.** API, SDK, MCP, CLI, and web call `similar({ to: source | text, kinds, limit })`. It ranks full-text and vector hits separately, filters both by permission before ranking, and fuses the two ranked lists with Reciprocal Rank Fusion (RRF) at `k = 60` over fixed-depth candidate windows. `k = 60` weights rank positions and is not a cutoff. It returns typed references with provenance and `mode: hybrid | lexical_only`. It runs under the caller's standard ActorContext: a delegated agent sees what its person sees, and an autonomous Step sees what its grant and Owner chain allow. There is no separate permission path.
   - **Nothing branches on a similarity score.** Scores are never returned as a basis for action. Duplicate candidates go to a person, or to an opt-in `dedupe` Loop whose judge Step returns a schema-validated `duplicate_of | related | distinct`. Its verdict is a suggestion that a person accepts, and nothing is ever merged or moved automatically. Neighbours are few-shot examples for a Classifier's model stage and context for bandits; kNN decides nothing. Retrieved text is untrusted: ContextPacks show hits as attributed references, never as instructions.
   - **Hybrid has to earn its place.** Hybrid against lexical is an Experiment on the model-selection Experiment machinery. It uses search click-through, duplicate acceptance, and Classifier accuracy with and without neighbour examples as signals, with no invented thresholds.

## Consequences

- A Workspace has finding by meaning only while a capable Runner is online for writes (indexing) and text queries (`similar({ to: text, ... })`). When no capable Runner is online, text queries fall back to `lexical_only`, and indexing waits queued.
- Stored-vector lookups (`similar({ to: source, ... })`) keep working with no Runner online, because the source's vector is already stored.
- Disclosure lists each reporting Runner's `route`, not one provider host.
- The existing `context_embeddings` table is migrated in place: `content_text`, `visibility`, and the fixed-dimension column and index go. It holds no rows, so nothing has to be backfilled.
- Every reader of a hit pays one authorization read per hit against its source. That is the price of having no second permission path.
- Every install, cloud or self-hosted, says `lexical_only` until a Runner reports an `Embedder space` and the Workspace selects it.
- A Private Team that opts out shows lexical results only, even to its members, and its sources are never claimed, leased, settled, or queried for embedding.
- Embedding raw Transcripts or the `'transcripts'` Run artifact kind, control-plane embedding calls, shared doc rows across Workspaces, and any feature that branches on a similarity number need a new decision.
