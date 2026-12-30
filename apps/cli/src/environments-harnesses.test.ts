import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { pinnedHarnesses } from '@kitman/agent-runtime/environment/harness-releases'
import { defaultRunnerSettings, PinnedHarnessIds } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { harnessVersionFromFlag, previousHarnessesAfter } from './runner-settings'
import { dockerObstacle, environmentWith, images, kitmanImage, realEngineTests } from './environments.test-support'
import { runnerHarnesses } from './runner-harnesses.test-support'

/** Tries to change `file` of the mount at `target` as root, and prints each way that worked. */
const changes = (target: string, file: string) => `[ "$(id -u)" = 0 ] || echo not root
for attempt in 'touch ${target}/new' 'mkdir ${target}/new' 'rm -f ${file}' 'echo changed >${file}' 'chmod 777 ${file}' 'mv ${file} ${file}.old'; do
  if sh -c "$attempt" 2>/dev/null; then echo "$attempt"; fi
done`

realEngineTests(it => {
  it.effect(
    'mounts each Harness and `kitman` so that even root in the Environment cannot change them',
    () =>
      Effect.gen(function* () {
        const given = yield* (yield* runnerHarnesses())(['codex', 'pi'])
        const shell = yield* environmentWith(images.alpine, given)

        for (const { source, target } of given.mounts) {
          const [name] = (yield* runCommand('find', [source, '-type', 'f', '-printf', '%P\n'])).split('\n')
          const file = `${target}/${name}`
          const contents = runCommand('sh', ['-c', 'cd "$0" && find . -type f -exec sha256sum {} + | sort', source])
          const before = yield* contents

          // The file is there, so what fails is changing it.
          expect(yield* shell(`test -s ${file} && echo there`)).toMatchObject({ output: 'there\n' })
          expect(yield* shell(changes(target, file))).toMatchObject({ output: '', exit: { exitCode: 0 } })
          expect(yield* shell(`mount -o remount,rw ${target} 2>/dev/null; ${changes(target, file)}`)).toMatchObject({
            output: '',
            exit: { exitCode: 0 }
          })
          expect(yield* contents).toBe(before)
        }
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    'mounts the previous version of a Harness set to it in the next Environment, and leaves the last one as it is',
    () =>
      Effect.gen(function* () {
        let settings = defaultRunnerSettings(true)
        const forEnvironment = yield* runnerHarnesses(Effect.sync(() => settings.previousHarnesses))

        const codexIn = Effect.gen(function* () {
          const given = yield* forEnvironment(['codex'])
          const shell = yield* environmentWith(images.alpine, given)

          return { version: Effect.map(shell(`${given.harnesses.codex?.program} --version`), ({ output }) => output) }
        })

        const { current, previous } = pinnedHarnesses.codex
        const before = yield* codexIn
        expect(yield* before.version).toContain(current.version)

        settings = {
          ...settings,
          previousHarnesses: previousHarnessesAfter(
            settings.previousHarnesses,
            harnessVersionFromFlag('codex=previous')
          )
        }

        const after = yield* codexIn
        expect(yield* after.version).toContain(previous.version)
        expect(yield* before.version).toContain(current.version)
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )

  it.effect(
    "runs every Harness at its pinned version, and `kitman`, from their mounts as the image's own user",
    ({ skip }) =>
      Effect.gen(function* () {
        skip(dockerObstacle !== undefined, dockerObstacle)

        const given = yield* (yield* runnerHarnesses())(PinnedHarnessIds)
        const shell = yield* environmentWith(yield* kitmanImage, given)

        for (const harness of PinnedHarnessIds)
          expect(yield* shell(`${given.harnesses[harness]?.program} --version </dev/null`)).toMatchObject({
            output: expect.stringContaining(pinnedHarnesses[harness].current.version),
            exit: { exitCode: 0 }
          })

        expect(yield* shell(`${given.kitman} --version`)).toMatchObject({
          output: 'dev\n',
          exit: { exitCode: 0 }
        })
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 900_000 }
  )
})
