import * as BunServices from '@effect/platform-bun/BunServices'
import { kitmanConfig } from '@kitman/core/config-provider'
import { defineConfig } from 'drizzle-kit'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'

const postgresUrl = await Effect.runPromise(
  Config.NonEmptyString('POSTGRES_URL').pipe(Effect.provide(kitmanConfig().pipe(Layer.provide(BunServices.layer))))
)

export default defineConfig({
  out: './drizzle',
  schema: [
    './src/schema/kitman.ts',
    './src/schema/delivery.ts',
    './src/schema/run.ts',
    './src/schema/better-auth.ts',
    './src/schema/redaction.ts',
    './src/schema/data-lifecycle.ts',
    './src/schema/following.ts',
    './src/schema/tasks.ts',
    './src/schema/secret.ts',
    './src/schema/kit.ts',
    './src/schema/storage.ts',
    './src/schema/network-host.ts',
    './src/schema/policy.ts',
    './src/schema/registry-connection.ts',
    './src/schema/repo-token.ts',
    './src/schema/model-profile.ts',
    './src/schema/model-price.ts',
    './src/schema/budget.ts',
    './src/schema/agent-rule.ts',
    './src/schema/experiment.ts',
    './src/schema/classifier.ts',
    './src/schema/similar.ts',
    './src/schema/doc.ts',
    './src/schema/signal.ts',
    './src/schema/approval-queue.ts',
    './src/schema/hosted-mcp.ts',
    './src/schema/schedule.ts',
    './src/schema/trigger-dispatch.ts'
  ],
  dialect: 'postgresql',
  dbCredentials: {
    url: postgresUrl
  }
})
