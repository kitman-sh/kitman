# 0028: Use OpenAPI As The API Contract Normalization Layer

## Status

Accepted. Amended by [ADR-0054](0054-build-task-management-as-an-effect-onion.md): task management derives its route schemas from Effect Schema. Amended by [ADR-0062](0062-define-every-contract-with-effect-schema.md): every route derives its schemas from Effect Schema.

## Context

Kitman uses Effect for application services and typed failures, TypeBox for runtime-validatable data contracts, Elysia for HTTP routes, Eden Treaty for in-repository clients, and Code Mode descriptors for MCP. These tools are type-safe only while they share one contract graph.

The API previously had two parallel descriptions of that graph. The production Elysia routes carried the real TypeBox schemas, while a handwritten Eden-only application repeated route paths and returned `undefined as never`. Code Mode descriptors also contained manually maintained input schemas and permissive placeholder fallbacks. Both copies could compile while silently widening literal unions to `unknown`, `string`, or `undefined` and drifting from runtime behavior.

## Decision

The contract pipeline is:

```text
TypeBox domain schemas
        ↓
production Elysia route graph
        └── OpenAPI normalization
                 ↓
        generated SDK/Code Mode operation contracts
```

- TypeBox schemas in `@kitman/core` are the source for request and response values. Constant tuples use `Type.UnionEnum(tuple)` so their literal types and JSON Schema enum values survive inference.
- The production Elysia route graph in `apps/api/src/contract.ts` is the source for paths, parameters, bodies, responses, and status codes. A second type-only Elysia application is prohibited.
- In-repository clients, the web included, call the API through the generated SDK, or through a plain fetch for a route the SDK does not expose. Eden Treaty is not used: parameterizing it with the route graph made the web's typecheck re-check the API's sources.
- OpenAPI is the normalization layer for SDK and Code Mode schema generation. We are not recreating an OpenAPI model in `@kitman-sh/sdk`.
- SDK operation metadata—namespaces, summaries, examples, idempotence, and approval policy—may remain hand-authored because it is not a transport schema.
- SDK convenience methods that adapt a real route are generated as named transformations of that route's OpenAPI contract. Every public SDK operation must have a generated input and output contract; generation fails on missing or ambiguous mappings.
- Effect remains the implementation and typed-error layer behind routes. It does not define a parallel transport contract.

## Consequences

- A route schema change reaches runtime validation, OpenAPI, SDK descriptors, and Code Mode from the same source.
- Contract generation and parity tests fail when a public SDK operation lacks a real API mapping.
- Adding a public operation requires a production Elysia route with concrete TypeBox request and response schemas before it can appear in Code Mode.
- Generated OpenAPI artifacts are committed for reviewability and checked for staleness in API tests.

## Rejected alternatives

### Maintain a lightweight Eden-only route mirror

Rejected because route names and placeholder handlers can appear type-safe while response, error, optionality, and literal information drifts from production.

### Hand-author JSON Schema in SDK operation descriptors

Rejected because it reinvents the OpenAPI contract and creates another schema authority. Descriptor metadata is useful; duplicate transport schemas are not.

### Generate Eden types from OpenAPI

Rejected for the in-repository client because Eden can infer directly from the real Elysia graph. OpenAPI remains valuable as the language-neutral boundary for generated SDK and MCP artifacts.
