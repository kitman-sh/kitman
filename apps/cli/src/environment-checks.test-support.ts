import { checkedWork as verificationOf } from '@kitman/agent-runtime/checked-origin.test-support'
import { Engine } from '@kitman/agent-runtime/environment/engine'
import { SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import { reportedSize } from '@kitman/agent-runtime/environment/reported-size'
import { verificationBudget } from '@kitman/agent-runtime/resource-budget'
import { autoComputeConcurrency, type ReportedSize } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { verifyingOn } from './checks-in-vm.test-support'
import { egressAuthorities } from './egress-for-tests'
import { EgressUnderTest, EngineFilesUnderTest, kitmanImage } from './environments.test-support'

/** Runs Verifications on the Engine under test, and gives the sizes it reports and the Environments it has left. */
export const verifications = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-sizes-' })
  const runnerId = `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
  const sizes: ReportedSize[] = []

  const engine = Context.get(
    yield* Layer.build(
      measuredEngine({ runnerId, file: `${directory}/sizes.json` }).pipe(
        Layer.provide(
          Layer.succeed(SizeReports, {
            report: size =>
              Effect.sync(() => {
                const reported = reportedSize(size)

                if (reported !== undefined) sizes.push(reported)
              })
          })
        )
      )
    ),
    Engine
  )

  const { verify, sync } = yield* verifyingOn(engine, {
    files: yield* EngineFilesUnderTest,
    image: yield* kitmanImage,
    runnerId,
    // Egress answers for the hosts it refuses with a certificate of the same authority.
    authorityDirectory: egressAuthorities((yield* EgressUnderTest).files.directory)
  })

  return { verify, sync, sizes, left: engine.list({ runnerId }), engine, runnerId }
})

const machineOf32Gib = { cores: 24, totalMemoryBytes: 32 * 1024 ** 3 }

/** What one Verification may use on such a machine with every setting on `auto`, for which a VM gets 5 GiB. */
export const defaultBudget = verificationBudget({
  ...machineOf32Gib,
  computeConcurrency: autoComputeConcurrency(machineOf32Gib.cores, machineOf32Gib.totalMemoryBytes)
})

/** Its base branch gives the check `database` a Postgres; its setup keeps what images Docker had before that. */
export const usesPostgres = {
  main: {
    'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  checks: { database: 'true' },
  sandbox: { services: [{ kind: 'postgres', checks: ['database', 'again'] }] }
})
`,
    '.devcontainer/devcontainer.json': '{ "postCreateCommand": "docker image ls >../images-at-setup" }'
  },
  feature: {}
}

/**
 * A Verification with an id of its own: a Runner stops every process on this machine that is marked with a Work Unit's
 * id, and these files run side by side.
 */
export const checkedWork = (...given: Parameters<typeof verificationOf>) => ({
  ...verificationOf(...given),
  id: `verification-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
})
