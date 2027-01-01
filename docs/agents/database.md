# Database guidance

Use this guide with the `database-deslop` skill when you write, review, or audit Kitman's SQL schemas, Drizzle migrations, queries, transactions, or locks. It records Kitman's database stack so audits load the right reference packs and don't flag intentional Kitman patterns as defects.

## When to load skills

Load `database-deslop` before changing or reviewing `packages/db`, `apps/api/src/infra/db.ts`, `apps/api/src/auth/auth.ts`, Drizzle migrations, or SQL queries anywhere in the monorepo. Load `postgres-drizzle` alongside it when you need Drizzle ORM idioms.

## Extension packs to load

Load only the core guides relevant to the diff:

- `modeling-and-primitives.md` (rules 1–6, 8–10)
- `migrations-and-ddl.md` (rules 11–15)
- `access-and-tenancy.md` (rules 16–20)
- `transactions-and-concurrency.md` (rules 21–28)
- `dialects-and-indexing.md` (rules 7, 29–32)
- `orm-and-round-trips.md` (rule 33)

For stack extension packs, load only:

- `references/orm/drizzle.md`
- `references/driver/pg.md`

Skip all other dialect, ORM, driver, and platform packs: MySQL, SQLite, Prisma, Kysely, Knex, TypeORM, Sequelize, MikroORM, Reylo, `postgres.js`, `mysql2`, `better-sqlite3`, `node:sqlite`, `@libsql/client`, `supabase-js`, PlanetScale, Cloudflare, Vercel, Next.js, and PgBouncer. Kitman connects directly to PostgreSQL without PgBouncer.

## Stack inventory

Use this inventory for `database-deslop` audit step 2:

- **Engine:** PostgreSQL 18 with `pgvector` (`pgvector/pgvector:0.8.7-pg18`, `--locale=C --encoding=UTF8`). Both development and production connect directly to PostgreSQL.
- **Runtime DB client:** `kitmanPgClientLayer` in [`packages/db/src/pg.ts`](../../packages/db/src/pg.ts) wraps `@effect/sql-pg` (`PgClient.make`) and pairs with `drizzle-orm/effect-postgres` (`PgDrizzle.makeWithDefaults()` in [`apps/api/src/infra/db.ts`](../../apps/api/src/infra/db.ts)). Defaults are `maxConnections: 10` (`KITMAN_PG_MAX_CONNECTIONS`), `jit: 'off'`, `statement_timeout: 15_000`, `lock_timeout: 5_000`, and `idle_in_transaction_session_timeout: 30_000`.
- **Auth client:** [`apps/api/src/auth/auth.ts`](../../apps/api/src/auth/auth.ts) uses `drizzle-orm/node-postgres`, `pg.Pool`, and `@better-auth/drizzle-adapter/relations-v2`.
- **Migration runner:** [`packages/db/src/migrate.main.ts`](../../packages/db/src/migrate.main.ts) calls `migrate()` from `drizzle-orm/node-postgres/migrator` on `new Pool({ max: 1 })`. It applies all pending migrations inside Drizzle's single batch transaction.
- **Schema and migrations:** Schema modules live in `packages/db/src/schema/*.ts` and are listed in [`packages/db/drizzle.config.ts`](../../packages/db/drizzle.config.ts). Migrations live in `packages/db/drizzle/` using snapshot format `9`. Generate with `bun run db:generate`, apply with `bun run db:migrate`, and rebase with `bun run db:rebase -- --target origin/<target>`. `packages/db/src/migration-history.test.ts` gates the migration chain.
- **Better Auth schema:** Follow [Better Auth generation](../migrations/better-auth-generation.md) when updating auth tables.

## Rule adaptations for Kitman

### Decoding and keyset cursors (rules 7 and 31)

- `kitmanPgTypes` in [`packages/db/src/pg.ts`](../../packages/db/src/pg.ts) registers ISO-string codecs for `timestamp` and `timestamptz`, plus a binary `tsvector` codec (OID 3614).
- Existing tables commonly use zoneless `timestamp` columns (UTC by convention). Don't flag untouched zoneless `timestamp` columns.
- For keyset pagination cursors, use `cursorInstantOf` and `isCursorInstant` (`timestamp`) or `utcCursorInstantOf` and `isUtcCursorInstant` (`timestamptz`) from [`@kitman/db/cursor-instant`](../../packages/db/src/cursor-instant.ts). These helpers preserve microsecond precision.
- Raw ``sql<number>`count(*)` `` without `::int` or `Number(...)` is still a real bug because `pg` returns OID 20 (`int8`) as a string.

### Migrations and DDL (rules 11–15)

- Because `migrate.main.ts` wraps pending migrations in Drizzle's single batch transaction, don't put `CREATE INDEX CONCURRENTLY` inside a standard generated migration without explicitly handling the transaction boundary.
- Never run `drizzle-kit push` against shared or production databases.
- Review `drizzle-kit generate` output for destructive `DROP COLUMN` and `ADD COLUMN` rename pairs, and for unsplit `ADD COLUMN ... NOT NULL` statements on live tables.
- Follow [After merging the target branch](development.md#after-merging-the-target-branch) to rebase migrations with `bun run db:rebase`.

### Access and tenancy (rules 16–20)

- Kitman enforces multi-tenancy in application and repository queries via `workspace_id` (`organizations.id`) and `team_id` (`teams.id` or `task_teams.team_id`).
- Kitman doesn't use Postgres RLS, so missing RLS isn't a defect.
- Missing workspace or team scoping on by-id access is a blocker. Optional `.where(undefined)` or empty `and(...)` filters on updates and deletes (rule 17) are also blockers.

### Transactions, retries, locks, and side effects (rules 21–28)

- `drizzle-orm/effect-postgres` inherits `@effect/sql-pg`'s ambient `sql.withTransaction(...)` through Effect context instead of passing a callback `tx` argument. Don't flag missing `tx` handles on `PgDrizzle` calls inside `sql.withTransaction`.
- Verify that direct `pg.Pool` and `drizzle-orm/node-postgres` paths (such as `auth.ts` and scripts) keep every statement in a transaction on one connection.
- `rerunVictims` in [`packages/db/src/pg.ts`](../../packages/db/src/pg.ts) retries outermost transactions up to 3 times on `DeadlockError` (`40P01`) and `SerializationError` (`40001`). Keep transaction bodies free of external side effects and outer mutable state.
- Use `afterCommit` from `@kitman/db/pg` to defer external side effects and lock-inverting follow-up transactions. Use `beforeCommit` from `@kitman/db/pg` for live-event writes.
- Follow [Row lock order](development.md#row-lock-order) for every `FOR UPDATE`, `FOR NO KEY UPDATE`, and advisory lock.
- `kitmanPgClientLayer` sets pool bounds and session timeouts. Audit any new direct `new Pool(...)` call for an `'error'` listener, `connectionTimeoutMillis`, server-side timeouts, and TLS verification.

### Schema invariants, predicates, and round trips (rules 1–6 and 29–33)

Apply these rules in full:

- Back domain invariants with `CHECK` constraints, not only TypeScript `$type<T>()` annotations.
- Pass `targetWhere` when targeting a partial unique index in `onConflict*`.
- Index foreign-key columns hit by joins, parent deletes, or key updates.
- Write timestamp ranges as half-open `[start, end)` intervals instead of `BETWEEN`.
- Bound list endpoints with an upper `LIMIT` and keyset pagination.
- Replace N+1 loops and per-row write loops with set-based queries or batched writes.
