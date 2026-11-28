# Better Auth schema generation

The Better Auth tables in `packages/db/src/schema/better-auth.ts` are generated
from `apps/api/src/auth/auth.ts`. Always regenerate before changing the auth
configuration or creating a database migration:

```sh
PATH=/usr/bin:/bin /usr/bin/npx --yes auth@1.6.25 generate \
  --config ./apps/api/src/auth/auth.ts \
  --output /tmp/kitman-better-auth-schema.ts \
  --yes
```

The repository uses Drizzle `1.0.0-rc.4`. Better Auth `1.6.25` also emits
Drizzle relation helpers that this Drizzle release cannot load, so retain the
generated table declarations and the application-owned indexes required by
`projects_team_workspace_fkey`, scope-directory keyset reads, and joins.

After reviewing the generated table declarations, run `bun db:generate` in an
isolated approved environment. Commit only its new forward migration and
snapshot; never rewrite an existing migration or snapshot. Then rehearse the
migration against a clone of an existing database before applying it.
