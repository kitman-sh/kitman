import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import { RunnerLoginInvalid, keepClaudeLogin, runnerLoginFile, runnerLoginTexts } from './runner-logins'

const runner = Effect.map(
  Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped()),
  dataDir => ({ dataDir, runnerId: 'runner-1' })
)

describe("the texts of a Runner's logins", () => {
  it.effect('are each token of the login it has, and none without one', () =>
    Effect.gen(function* () {
      const kept = yield* runner

      expect(yield* runnerLoginTexts(kept)).toEqual([])

      const claudeAiOauth = {
        accessToken: 'sk-ant-oat01-the-access-token',
        refreshToken: 'sk-ant-ort01-the-refresh-token',
        subscriptionType: 'a-subscription-type'
      }

      yield* keepClaudeLogin(kept, { kind: 'normal', claudeAiOauth }, Effect.void)

      expect(yield* runnerLoginTexts(kept)).toEqual([claudeAiOauth.accessToken, claudeAiOauth.refreshToken])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect.each(['', '{"kind":"setup_token"}'])('fail for a file that has none to look for: %j', content =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = yield* runner
      const file = runnerLoginFile({ ...kept, harness: 'claude' })
      yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true })
      yield* fs.writeFileString(file, content)

      expect(yield* Effect.flip(runnerLoginTexts(kept))).toBeInstanceOf(RunnerLoginInvalid)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
