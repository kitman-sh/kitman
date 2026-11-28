import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { encodeJsonStringSync } from '@kitman/core/json'
import { runCommand, runScript, ScriptError } from './script'

const program = Effect.gen(function* () {
  const architecture = process.argv[2]

  if (architecture !== 'amd64' && architecture !== 'arm64')
    return yield* new ScriptError({ message: 'usage: platform-native-smoke.ts <amd64|arm64>' })

  const specificImage = yield* Config.option(Config.String(`NATIVE_SMOKE_IMAGE_${architecture.toUpperCase()}`))
  const sharedImage = yield* Config.option(Config.String('NATIVE_SMOKE_IMAGE'))
  const image = Option.getOrUndefined(Option.orElse(specificImage, () => sharedImage))

  if (image === undefined)
    return yield* new ScriptError({
      message: 'NATIVE_SMOKE_IMAGE_<ARCH> is required and must be an immutable child reference'
    })

  if (!/@sha256:[a-f0-9]{64}$/u.test(image))
    return yield* new ScriptError({ message: 'NATIVE_SMOKE_IMAGE must be an immutable digest reference' })

  const expectedMachine = architecture === 'amd64' ? ['x86_64', 'amd64'] : ['aarch64', 'arm64']
  const observedMachine = yield* runCommand('uname', ['-m'])

  if (!expectedMachine.includes(observedMachine)) {
    yield* Console.error(
      encodeJsonStringSync({ contract: 'platform-native-smoke.v1', status: 'not_run', architecture, observedMachine })
    )

    return yield* new ScriptError({ message: `native_runner_required:${architecture}` })
  }

  const output = yield* runCommand('docker', [
    'run',
    '--rm',
    '--platform',
    `linux/${architecture}`,
    '--entrypoint',
    'bun',
    image,
    '-e',
    'console.log(process.arch)'
  ])

  const expectedProcessArchitecture = architecture === 'amd64' ? 'x64' : 'arm64'

  if (output !== expectedProcessArchitecture)
    return yield* new ScriptError({ message: `process_architecture_mismatch:${output}` })

  yield* Console.log(
    encodeJsonStringSync({
      contract: 'platform-native-smoke.v1',
      status: 'verified',
      architecture,
      observedMachine,
      observedProcessArchitecture: output,
      immutableChildReference: image
    })
  )
})

runScript(program)
