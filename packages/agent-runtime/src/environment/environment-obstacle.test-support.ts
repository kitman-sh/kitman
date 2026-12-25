import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import { runCommand } from '../command'
import { unixSocketsAllowed } from '../unix-sockets.test-support'

/** Why this machine cannot start VMs from the Engine's service, if it cannot. */
export const environmentObstacle = ({
  kvm = '/dev/kvm',
  platform = process.platform
}: { readonly kvm?: string; readonly platform?: NodeJS.Platform } = {}) =>
  Effect.gen(function* () {
    if (platform !== 'linux') return 'the Engine runs only on Linux'
    const fs = yield* FileSystem.FileSystem

    if (!(yield* fs.exists(kvm))) return `this machine has no KVM: ${kvm} is missing`

    if (Option.isNone(yield* Effect.option(Effect.scoped(fs.open(kvm, { flag: 'r+' })))))
      return `this user cannot open ${kvm}`

    if (!unixSocketsAllowed) return 'this process may not open a Unix socket'
    const manager = yield* Effect.option(runCommand('systemctl', ['--user', 'show', '--property=Version']))

    return Option.isNone(manager) ? 'there is no systemd user manager' : undefined
  })
