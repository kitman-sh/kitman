import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import { readDoc, searchDocs } from '@kitman/mcp/docs'
import * as Effect from 'effect/Effect'
import { runEffect } from './commands'
import { cliTest, failureMessage, logged } from './test-support'

const query = 'override an agent harness for a team'

describe('kitman docs', () => {
  it.effect('search prints the ranked sections, each with its path, link and excerpt', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['docs', 'search', query, '--limit', '2'])
        const output = yield* logged
        const [first, second] = searchDocs({ query, limit: 2 }).items

        expect(output.startsWith('Override › Model Profiles\n')).toBe(true)
        expect(output).toContain(
          '  choose-and-measure-models/override#model-profiles   https://kitman.sh/docs/choose-and-measure-models/override#model-profiles'
        )
        expect(output).toContain(`  ${first?.excerpt}`)
        expect(second?.title).toBe('Loop Operations Guide › Agents and effort')
        expect(output).toContain('Loop Operations Guide › Agents and effort')
        expect(output).toContain(
          '  loop-operations#agents-and-effort   https://kitman.sh/docs/loop-operations#agents-and-effort'
        )
        expect(output).toContain('Read one with: kitman docs read <path>')
      })
    )
  )

  it.effect('search --json prints what the Code Mode search returns', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['docs', 'search', query, '--json'])

        expect(decodeJsonStringSync(yield* logged)).toEqual(searchDocs({ query }))
      })
    )
  )

  it.effect('search says when no section matches', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['docs', 'search', 'zzyzx'])

        expect(yield* logged).toBe('No docs section matches "zzyzx".')
      })
    )
  )

  it.effect('read prints a section whole', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['docs', 'read', 'loop-operations#agents-and-effort'])
        const output = yield* logged

        expect(
          output.startsWith(
            'Loop Operations Guide › Agents and effort\nhttps://kitman.sh/docs/loop-operations#agents-and-effort\n\n## Agents and effort'
          )
        ).toBe(true)
        expect(output).toContain('fallbacks: []` clears them')
      })
    )
  )

  it.effect('read --json prints what the Code Mode read returns', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['docs', 'read', 'sdk/loop/config#AgentConfig', '--json'])

        expect(decodeJsonStringSync(yield* logged)).toEqual(readDoc({ path: 'sdk/loop/config#AgentConfig' }))
      })
    )
  )

  it.effect('read fails for a path it does not have, naming sections to read instead', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const message = yield* failureMessage(runEffect(['docs', 'read', 'loop-operations#agent-layers']))

        expect(message).toContain('No docs section at loop-operations#agent-layers')
        expect(message).toContain('loop-operations#agents-and-effort')
      })
    )
  )

  it.effect('the CLI help points to docs search', () =>
    cliTest(() =>
      Effect.gen(function* () {
        yield* runEffect(['--help'])

        expect(yield* logged).toContain('kitman docs search "<query>"')
      })
    )
  )
})
