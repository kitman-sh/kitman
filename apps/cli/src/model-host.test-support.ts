import { runCommand } from '@kitman/agent-runtime/command'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import { images } from './environments.test-support'
import { pullImage } from './shared-images.test-support'

/** Where Claude Code finds its model when nothing tells it otherwise. */
export const modelHost = 'api.anthropic.com'

/** Where Codex finds its model when nothing tells it otherwise. */
export const codexModelHost = 'api.openai.com'

/** An address of this machine's loopback, not its usual one, where something else may listen on 443. */
export const loopbackAddress = Effect.sync(
  () => `127.${[...SecureRandom.randomBytesUnsafe(3)].map(byte => 1 + (byte % 254)).join('.')}`
)

/** Forwards `address`:443 to `port` of this machine; Docker's root may listen there, and this process may not. */
export const onHttpsPort = (address: string, port: number) =>
  Effect.gen(function* () {
    const name = `kitman-test-https-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`
    yield* pullImage(images.alpine)
    yield* Effect.acquireRelease(
      runCommand('docker', [
        'run',
        '--detach',
        '--rm',
        '--network',
        'host',
        '--name',
        name,
        images.alpine,
        'nc',
        '-lk',
        '-s',
        address,
        '-p',
        '443',
        '-e',
        'nc',
        '127.0.0.1',
        String(port)
      ]),
      () => Effect.ignore(runCommand('docker', ['rm', '--force', name]))
    )
  })
