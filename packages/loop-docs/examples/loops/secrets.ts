// #region secrets
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { agent, defineLoop, step } from '@kitman-sh/sdk/loop'

const researcher = agent('researcher')

const Dashboards = Schema.Array(Schema.Struct({ title: Schema.String }))

export class GrafanaUnreachable extends Schema.TaggedError<GrafanaUnreachable>()('GrafanaUnreachable', {
  reason: Schema.String
}) {}

/** The titles of Grafana's dashboards, read with the Loop's Grafana token. */
export const dashboards = step('dashboards', {
  payload: {},
  success: Schema.Array(Schema.String),
  error: GrafanaUnreachable,
  run: () =>
    Effect.gen(function* () {
      // Kitman refuses a Run before it starts when the Secret has no value.
      const token = yield* Effect.orDie(Config.Redacted('GRAFANA_TOKEN'))

      const found = yield* Effect.tryPromise({
        try: () =>
          fetch('https://grafana.acme.test/api/search', {
            headers: { Authorization: `Bearer ${Redacted.value(token)}` }
          }).then(response => response.json()),
        catch: error => new GrafanaUnreachable({ reason: String(error) })
      }).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Dashboards)),
        Effect.mapError(error => new GrafanaUnreachable({ reason: error.message }))
      )

      return found.map(dashboard => dashboard.title)
    })
})

export default defineLoop({
  id: 'slow-queries',
  title: 'Slow queries',
  input: Schema.Struct({}),
  output: Schema.Struct({ report: Schema.String }),
  agents: { researcher: 'researcher' },
  checkout: 'none',
  capabilities: ['agent_work'],
  secrets: ['GRAFANA_TOKEN'],
  network: { hosts: ['grafana.acme.test'] },
  run: () =>
    Effect.gen(function* () {
      const titles = yield* dashboards({})

      return yield* researcher('query', {
        prompt: `Find the slow queries on these Grafana dashboards: ${titles.join(', ')}`,
        output: Schema.Struct({ report: Schema.String }),
        secrets: ['GRAFANA_TOKEN']
      })
    })
})
// #endregion
