import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { runEffect } from './commands'
import { missionNoun } from './mission-noun'
import { cliTest, logged } from './test-support'

const help = (args: readonly string[]) =>
  cliTest(() =>
    Effect.gen(function* () {
      yield* runEffect(args)

      return yield* logged
    })
  )

describe('kitman project --help', () => {
  it.live('takes its command and noun from the noun module', () =>
    Effect.gen(function* () {
      const text = yield* help([missionNoun.command, '--help'])

      expect(text).toContain(`kitman ${missionNoun.command} show <${missionNoun.command}> [--json]`)
      expect(text).toContain(`as the Milestone's close or else the ${missionNoun.noun}'s`)
    })
  )
})
