# Define every contract with Effect Schema

- Status: Accepted
- Date: 2026-10-16
- Supersedes: the "other contexts keep their TypeBox contracts" consequence and the "not doing" item of [ADR-0054](0054-build-task-management-as-an-effect-onion.md)
- Amends: [ADR-0028](0028-use-openapi-as-the-api-contract-normalization-layer.md) (every route schema now comes from Effect Schema)

## Context

ADR-0054 made Effect Schema the contract source for task management. Every other context kept hand-written TypeBox, so the code had two schema languages. The live RPC group also needed a bridge, `fromTypeBox`, to carry core contracts. The SDK, Loops and the live RPC group were already Effect Schema.

## Decision

- **Every contract in `@kitman/core`, the API, the CLI and the live RPC group is an Effect Schema.** The live RPC group uses the core schemas directly, and `fromTypeBox` is gone.
- **`@kitman/core/schema` holds the shared helpers:**
  - `standard(schema, { status?, refused? })` is a route's body, params or headers validator, with its JSON Schema for OpenAPI. The validator is a copy, so the shared schema stays unchanged.
  - `standardResponse(schema)` validates a handler's value by encoding it, and documents the encoded form.
  - `guard(schema)` is a type guard for a value that is already a `schema` value.
  - `jsonSchema(schema)` is the closed JSON Schema used for Agent Auth registration and in tests.
  - `Numeric` and `isWholeNumber` are for numbers a query or a JSON body may carry as strings.
  - `isDateTime` is the RFC 3339 check.
- **The former TypeBox routes keep their wire behaviour:**
  - An invalid value still answers 400. A validator carries its `invalidStatus`, and the task routes still answer 422.
  - Unmodelled properties are stripped, from bodies and from responses.
  - A property set to `undefined` reads as left out. `guard` and the validators retry once without such properties.
  - A query reaches its route as the strings the URL carried, through the `rawQuery` transform. Without it, Elysia's Standard Schema parser splits values at commas and reads bracketed values as JSON.
  - A Secret refusal never quotes the value.
- **Generated contracts close every object**, as TypeBox's `additionalProperties: false` did for core contracts.

## Consequences

- One schema language. Domain types come from `Schema['Type']`, and they are readonly. JSON columns that hold them are typed readonly too.
- The OpenAPI document and the Code Mode contracts change their spelling but mean the same:
  - `integer` instead of `number` with `multipleOf: 1`;
  - `enum` instead of `anyOf` of literals;
  - flattened composites;
  - `propertyNames` for records.

  Effect emits `minLength` as half the UTF-16 length, rounded up, because JSON Schema counts code points. So a generated input schema is looser there than the server, which still enforces the full length.
- Objects that a TypeBox route left open are closed in the generated contracts. The server strips unmodelled properties as before.
- `typebox` stays only where Kitman checks a JSON Schema that is data, not code: a Step Brief's declared output and a Loop manifest's declared input. Effect Schema does not interpret JSON Schema documents.

## Not doing

- Replacing Elysia with Effect's HTTP API.
- Moving the task routes to the shared `standard` helper. They keep their own helper and answer 422 as ADR-0054 set.
