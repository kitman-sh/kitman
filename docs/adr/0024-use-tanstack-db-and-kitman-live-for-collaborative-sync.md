# ADR-0024: Use TanStack DB And Kitman Live For Collaborative Sync

## Status

Accepted

## Date

2026-06-27

## Context

Kitman needs the web product to feel alive and collaborative. Boards, task details, runner activity, sessions, comments, links, assets, and presence should update across users without manual refresh. Local user actions should feel instant, while the server remains authoritative for permissions, audit, automation, and durable state.

The current stack already contains most of the server-side foundation:

- PostgreSQL is the canonical state store.
- Elysia exposes `/v1/live` as a WebSocket endpoint.
- `@kitman/live` defines replay, subscribe, ack, reconnect, and scoped live session concepts.
- `live_events` stores durable, scoped domain events.
- Services append live events in the same transaction path as task, session, agent run, memory, link, asset, dependency, and context-pack changes.

The web app currently uses Nuxt, Vue, Nuxt UI, and TanStack Query through `@peterbud/nuxt-query`. TanStack Query is good for server-state fetching and invalidation, but the dashboard needs a richer client-side model for reactive collections, derived live queries, and optimistic mutations across related records.

## Decision

Use TanStack DB as the browser-side reactive data layer, backed by the existing Kitman API and `/v1/live` event stream.

TanStack DB will own normalized client collections and live queries for dashboard data. Kitman Live remains the realtime transport, event replay mechanism, and server-authoritative event source. API routes remain the write boundary. PostgreSQL remains the durable source of truth.

The initial web live-sync implementation will:

- add a `web` live client kind;
- add browser-safe live authentication;
- create TanStack DB collections for workspace, project, task, placement, session, agent run, and related dashboard data;
- hydrate collections through existing API endpoints;
- subscribe to Kitman Live events by workspace, project, and task scope;
- apply events directly where payloads are sufficient;
- refetch or reconcile when events are intentionally partial;
- use optimistic TanStack DB mutations for card movement, task status, assignment, and lightweight metadata edits;
- treat server-confirmed events as authoritative over optimistic state.

For horizontal API deployments, event fanout must not rely only on process-local subscribers. API pods should use PostgreSQL `LISTEN/NOTIFY` with live event IDs, then load committed events from `live_events` before delivering them to local subscribers.

Presence is a separate ephemeral channel. It must not be stored as durable audit history in `live_events`.

## Invariants

- PostgreSQL is the source of truth.
- The API is the write authority.
- The browser does not write directly to the database.
- Kitman Live is the realtime transport for domain events.
- TanStack DB is the browser-side reactive collection and live-query layer.
- Live events are additive public contracts once emitted.
- Server events win over optimistic client state.
- Browser reconnect must replay missed events using event cursors.
- Duplicate event IDs must be ignored.
- Presence is ephemeral and TTL-based.

## Alternatives Considered

### TanStack Query invalidation only

Rejected as the final architecture. Query invalidation remains useful for refetch and fallback reconciliation, but it becomes hard to keep complex board and detail surfaces coherent when multiple entities update at once. It also pushes too much derived-state work into endpoint-shaped query caches.

### Bespoke client store

Rejected. TanStack DB provides the needed collection, live query, and optimistic mutation primitives while staying inside the TanStack ecosystem already used by the web app.

### Use only the existing `@kitman/live` reducer

Rejected as the web application architecture. The current live reducer is useful for event projections and should inform the implementation, but the dashboard needs broader local collections, joins, derived queries, optimistic writes, and Vue bindings.

## Consequences

- The web app gains a first-class live client state layer.
- Existing API and service boundaries remain authoritative.
- Existing live events become user-facing UI synchronization contracts.
- Some live event payloads may need additive fields for efficient collection updates.
- Multi-pod live fanout becomes required before remote production scale.
- Presence requires a new ephemeral data path.

## References

- TanStack DB: https://tanstack.com/db/latest/docs/overview
- TanStack DB Vue: https://tanstack.com/db/latest/docs/framework/vue/overview
- TanStack Query Collection: https://tanstack.com/db/latest/docs/collections/query-collection
- Elysia WebSocket: https://elysiajs.com/patterns/websocket
- PostgreSQL NOTIFY: https://www.postgresql.org/docs/current/sql-notify.html
