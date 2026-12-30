import * as BunServices from '@effect/platform-bun/BunServices'
import { expect } from '@effect/vitest'
import { runCommand } from '@kitman/agent-runtime/command'
import { Engine, GiB } from '@kitman/agent-runtime/environment/engine'
import { EngineUnderTest, readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { EngineFilesUnderTest, realEngineTests } from './environments.test-support'

const login = 'sk-ant-oat01-a-planted-login-0123456789'

const beside = 'written-beside-the-mounted-login'

const guestLogin = '/opt/kitman-login'

realEngineTests(it => {
  it.effect(
    'saves no snapshot of an Environment while a login is mounted in it, and has the login in no file of its own',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const engine = yield* Engine
        const { image, snapshots } = yield* EngineUnderTest
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-login-' })
        yield* fs.writeFileString(`${directory}/claude.json`, login)

        const { id } = yield* Effect.acquireRelease(
          engine.create({
            runnerId: 'runner-1',
            work: { kind: 'other' },
            image,
            cpus: 2,
            memory: GiB.make(2),
            mounts: [{ source: directory, target: guestLogin }]
          }),
          environment => Effect.orDie(engine.remove(environment.id))
        )

        yield* engine.start(id)

        const command = yield* engine.run(id, {
          command: ['sh', '-c', `grep -c sk-ant ${guestLogin}/claude.json; echo ${beside} >/root/beside; sync`]
        })

        expect(yield* readCommandOutput(command)).toMatchObject({ output: '1\n', exit: { exitCode: 0 } })

        yield* fs.makeDirectory(snapshots, { recursive: true })
        const refused = yield* Effect.flip(engine.save(id, `${snapshots}/with-a-login`))

        expect(refused.message).toContain('does not support host mounts')

        const { directory: engineDirectory } = yield* EngineFilesUnderTest

        const filesWith = (text: string) =>
          runCommand('sh', ['-c', 'grep -rlaF -- "$1" "$2" || [ $? = 1 ]', 'sh', text, engineDirectory])

        expect(yield* filesWith(login)).toBe('')
        expect(yield* filesWith(beside)).toContain('storage.qcow2')
      }).pipe(Effect.provide(BunServices.layer)),
    { timeout: 600_000 }
  )
})
