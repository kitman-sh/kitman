# Find related work by meaning with one Embedder per Workspace and rank-fused retrieval

- Status: Accepted
- Date: 2026-12-13
- Amends: the ContextPack entry in [CONTEXT.md](../../CONTEXT.md#contextpack) (embeddings found candidates only in principle; this decides how)

## Context

Kitman finds related work only by words: Postgres full-text search over Run artifacts and `ILIKE` over names. A Task, Memory, Decision, Review finding, Run output or doc that says the same thing in other words is missed. Five consumers need the same answer to "what is related to this?": search, duplicate finding (Tasks, Kitman Feedback, Review findings), ContextPack candidates, the PM shaping Missions, and model selection (few-shot examples for a Classifier's model stage, neighbour context for S5 bandits in the Mission "Choose and measure agent models").

pgvector 0.8.7 is installed in every database Kitman runs on (`pgvector/pgvector:0.8.7-pg18` in production, `0.8.7-pg16` in CI). A `context_embeddings` table exists from an early migration: a fixed `vector(1536)`, a copy of the source text in `content_text`, and a copied `visibility`. No code writes or reads it, and nothing computes embeddings.

Three forces shape the design. Private Team data must not leak through a second copy or a second permission path ([ADR-0076](0076-let-the-workspace-or-a-team-own-work-context-and-keep-private-work-to-its-members.md)). Kitman ships no thresholds, so no feature may act on a similarity number. And Kitman runs on one small node, so a backfill must not starve interactive work.

## Decision

1. **The Embedder is a Workspace setting, not a Model Profile.** It is `{ provider, endpoint?, model, dimensions, secretRef?, state: active | backfilling | unavailable }` and defines the Workspace's vector space, so changing it re-embeds the Workspace. It is not chosen per Step. It has four modes:
   - **Kitman-managed**, the default on Kitman's cloud, configured by the operator;
   - **bring your own provider**, through a Workspace Secret that only the control plane reads;
   - **self-hosted endpoint** (Ollama, TEI, llama.cpp or any OpenAI-compatible server);
   - **none**, lexical only, the default for self-hosted installs until someone configures one.

   Every mode speaks one OpenAI-compatible `/v1/embeddings` contract from the control plane worker. Runners never embed: they sleep and fill with Builds, so interactive search could not embed its query.

2. **Settings say what leaves Kitman.** The Workspace's settings name which kinds of text are sent, to which provider and host. A Private Team's settings say the same, and the Team can opt out to lexical only.
3. **The store keeps vectors, never text, and never a copied permission.** `context_embeddings` keeps `workspace_id`, `owner_team_id` (null for Workspace-owned sources, changed in the same transaction as an Owner transfer), the source reference, a content hash and the vector. Text is read live from its source. `owner_team_id` is only an index pre-filter. Every hit is authorized again against its source when it is read, and the source wins.
4. **One table, untyped `halfvec`, one partial HNSW index per Embedder.** Each index is an expression index over `embedding::halfvec(N)` with `halfvec_cosine_ops`, `WHERE embedder_id = …`. Queries use pgvector's iterative index scan, so the Owner pre-filter keeps recall. There is no fixed dimension and no table per Embedder. HNSW on `halfvec` indexes up to 4000 dimensions, so an Embedder with more is refused when it is saved.
5. **Changing the Embedder is blue/green.** The new Embedder backfills while the old one serves. The swap is atomic, then the old vectors and index are dropped. A query compares only vectors of one Embedder and version.
6. **Curated sources only, deleted with their source.** Sources in v1 are Tasks (title, description, acceptance criteria, Promise), accepted Memory, Decisions, Review findings, Run outputs and summaries, and docs. Raw Transcripts are not embedded. Deleting a source, its Team or its Workspace deletes its vectors, because a vector can be inverted back towards its text. Exports leave vectors out, and they are recomputed from the sources.
7. **Docs are indexed once per Kit digest per Embedder.** On the Kitman-managed Embedder, one shared set of rows serves every Workspace. A Workspace with its own Embedder embeds the docs of its installed Kits as its own rows, on its own usage, so `similar()` works the same whatever the mode.
8. **One coalescing, fair pipeline.** A source change enqueues a job carrying only the source id. One pending row per (Workspace, source type, source id, Embedder) folds rapid edits into one job, so there is no debounce interval. The worker embeds the source's current content and skips it when the content hash, which includes the slicer version, is unchanged. Work is batched and queued fairly per Workspace. Each source has a status: `pending`, `active`, `stale` or `failed`. Tokens are recorded per Workspace and Embedder. Cost stays unknown until the price catalogue prices the Embedder's model, because Kitman invents no prices.
9. **One query, `similar()`, everywhere.** API, SDK, MCP, CLI and web call `similar({ to: source | text, kinds, limit })`. It ranks full-text and vector hits separately, filters both by permission before ranking, and fuses the two ranked lists with Reciprocal Rank Fusion. RRF uses only rank positions, with the paper's constant k = 60, which weights ranks and is no cutoff. It returns typed references with provenance and `mode: hybrid | lexical_only`. It runs under the caller's standard ActorContext: a delegated agent sees what its person sees, and an autonomous Step sees what its grant and Owner chain allow. There is no separate permission path.
10. **Nothing branches on a similarity score.** Scores are never returned as a basis for action. Duplicate candidates go to a person, or to an opt-in `dedupe` Loop whose judge Step returns a schema-validated `duplicate_of | related | distinct`. Its verdict is a suggestion that a person accepts, and nothing is ever merged or moved automatically. Neighbours are few-shot examples for a Classifier's model stage and context for bandits; kNN decides nothing. Retrieved text is untrusted: ContextPacks show hits as attributed references, never as instructions.
11. **Hybrid has to earn its place.** Hybrid against lexical is an Experiment on the model-selection Experiment machinery. It uses search click-through, duplicate acceptance, and Classifier accuracy with and without neighbour examples as signals, with no invented thresholds.

## Consequences

- The existing `context_embeddings` table is migrated in place: `content_text`, `visibility` and the fixed-dimension column and index go. It holds no rows, so nothing has to be backfilled.
- Every reader of a hit pays one authorization read per hit against its source. That is the price of having no second permission path.
- Self-hosted installs gain nothing until an operator configures an Embedder, and every surface says `lexical_only` until then.
- A Private Team that opts out shows lexical results only, even to its members.
- Embedding raw Transcripts, Runner-local embedding and any feature that branches on a similarity number need a new decision.
