import { runCommand } from '@kitman/agent-runtime/command'
import * as Effect from 'effect/Effect'

/** Makes a network where every address is this machine, so nothing leaves it. */
const everyAddressHere = 'ip link set lo up && ip route add local 0.0.0.0/0 dev lo'

const asRootOfOwnNetwork = ['--user', '--map-root-user', '--net'] as const

/** Runs what follows as this user again, who then cannot change the network. */
const asThisUser = `unshare --user --map-user=${process.getuid?.()} --map-group=${process.getgid?.()}`

const quoted = (word: string) => `'${word.replaceAll("'", String.raw`'\''`)}'`

/** Why this machine cannot give a program a network of its own, if it cannot. */
export const ownNetworkObstacle = runCommand('unshare', [
  ...asRootOfOwnNetwork,
  'sh',
  '-c',
  `${everyAddressHere} && exec ${asThisUser} true`
]).pipe(
  Effect.as(undefined),
  Effect.catch(error => Effect.succeed(`this user cannot make a network of its own: ${error.message}`))
)

/** What starts the script `file`, whose text is `ownNetworkScript`, with a command after it. */
export const inOwnNetwork = (file: string) => ['unshare', ...asRootOfOwnNetwork, 'sh', file]

/** Runs its arguments in a network of their own, once each DNS query sent there adds its name to the file `lookups`. */
export const ownNetworkScript = (lookups: string) =>
  [
    'set -e',
    everyAddressHere,
    `${[process.execPath, `${import.meta.dirname}/lookup-recorder.test-support.ts`].map(quoted).join(' ')} >${quoted(lookups)} &`,
    `until [ -s ${quoted(lookups)} ]; do sleep 0.1; done`,
    `exec ${asThisUser} "$@"`,
    ''
  ].join('\n')
