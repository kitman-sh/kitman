/**
 * Prices the tokens the agent Steps of a Workspace's Runs reported, per Harness and model, Step kind and Task, ranks
 * them per Loop, Step, Agent and Run, and estimates the Kitman MCP share against KIT-273's. It takes the top-level Runs
 * created from --start to --end, both whole days in UTC, with their Child Runs.
 *
 *   KITMAN_TOKEN=<access token> bun scripts/token-report.ts --workspace <id> [--start 2026-11-21] [--end 2026-11-25]
 *     [--days 7] [--assume-model claude=claude-opus-5-5] [--team <id>] [--limit 15]
 *
 * Without --start it takes the --days days up to --end, which is today by default. --assume-model, once per Harness,
 * names the model to price attempts at that were launched on that Harness's default. --limit cuts the rankings, not
 * the costs. KITMAN_API_URL picks the API, https://api.kitman.sh by default. It prints Markdown.
 */
import type { AgentEvent, TranscriptPage } from '@kitman/core'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { runScript, ScriptError } from './script'
import { costLines } from './token-report-cost'
import { reportFlags } from './token-report-flags'
import { kitmanCharacters, kitmanShare, reportLines, spentAttempts, type SpentAttempt } from './token-report-ranking'
import { rootsIn, withChildRuns } from './token-report-runs'

const usage = new ScriptError({
  message:
    'Usage: KITMAN_TOKEN=<access token> bun scripts/token-report.ts --workspace <id> [--start <YYYY-MM-DD>] [--end <YYYY-MM-DD>] [--days 7] [--assume-model <harness>=<model>] [--team <id>] [--limit 15]'
})

const report = Effect.gen(function* () {
  const token = yield* Config.String('KITMAN_TOKEN').pipe(Config.withDefault(''))
  const apiUrl = yield* Config.String('KITMAN_API_URL').pipe(Config.withDefault('https://api.kitman.sh'))

  const flags = reportFlags(process.argv, yield* Clock.currentTimeMillis)

  if (token === '' || flags === undefined) return yield* usage
  const { workspaceId, range, assumed, limit, teamId } = flags

  const client = new KitmanEffectClient({
    baseUrl: apiUrl,
    headers: { authorization: `Bearer ${token}` }
  })

  const roots = yield* rootsIn(range, page =>
    client.listRuns(workspaceId, { ...page, limit: 100, ...(teamId === undefined ? undefined : { teamId }) })
  )

  const reached = yield* withChildRuns(roots, runId => client.showRun(runId))

  const attempts = reached.flatMap(({ shown, tasks }) => spentAttempts(shown.header.loopTitle, shown, tasks))

  const unreported = reached.reduce(
    (sum, { shown }) =>
      sum +
      shown.steps
        .flatMap(step => step.attempts)
        .filter(attempt => attempt.tokens === undefined || attempt.tokens === 'none').length,
    0
  )

  const transcriptOf = (attempt: SpentAttempt) =>
    Effect.gen(function* () {
      const events: AgentEvent[] = []

      for (let cursor: number | undefined = 0; cursor !== undefined;) {
        const page: TranscriptPage = yield* client.readTranscript(
          attempt.runId,
          attempt.stepAttemptId,
          cursor === 0 ? {} : { after: cursor }
        )

        events.push(...page.items.map(entry => entry.event))
        cursor = page.next
      }

      return { tokens: attempt.tokens, ...kitmanCharacters(events) }
    })

  const read = yield* Effect.forEach(attempts, transcriptOf, { concurrency: 4 })

  yield* Console.log(
    reportLines({
      range,
      cost: costLines({ attempts, assumed }),
      runs: reached.length,
      unreported,
      attempts,
      kitmanShare: kitmanShare(read),
      limit
    }).join('\n')
  )
})

runScript(report)
