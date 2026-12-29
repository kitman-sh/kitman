import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import { EnvironmentPolicy, VmId } from './policy'

const PolicyFile = Schema.fromJsonString(EnvironmentPolicy)

const vmOf = (file: string) => Schema.decodeOption(VmId)(file.replace(/\.json$/u, ''))

/**
 * The policies kept in `directory`, one file per VM. A change counts once its file is written, so a restart never
 * brings an older policy back.
 */
export const openPolicies = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const writing = Semaphore.makeUnsafe(1)
    const policies = new Map<VmId, EnvironmentPolicy>()
    const watchers = new Set<() => void>()
    const changed = Effect.sync(() => watchers.forEach(look => look()))
    const fileOf = (vm: VmId) => `${directory}/${vm}.json`

    for (const file of yield* fs.readDirectory(directory)) {
      if (!file.endsWith('.json')) continue

      yield* Effect.gen(function* () {
        const vm = yield* Effect.fromOption(vmOf(file))
        const policy = Schema.decodeOption(PolicyFile)(yield* fs.readFileString(`${directory}/${file}`))
        // Why it cannot be decoded would quote it, and it may hold a Secret's value.
        policies.set(vm, yield* Effect.fromOption(policy))
      }).pipe(
        // Its VM is then unknown, and reaches nothing.
        Effect.catch(error => Effect.logWarning('egress_policy_unreadable', { file, reason: error.message }))
      )
    }

    return {
      get: (vm: VmId) => policies.get(vm),
      vms: () => [...policies.keys()],
      /** What `find` finds in the policy of `vm`, now or once a change of it lets it find something. */
      awaiting: <A>(vm: VmId, find: (policy: EnvironmentPolicy | undefined) => A | undefined) =>
        Effect.callback<A>(resume => {
          const look = () => {
            const found = find(policies.get(vm))

            if (found === undefined) return
            watchers.delete(look)
            resume(Effect.succeed(found))
          }

          watchers.add(look)
          look()

          return Effect.sync(() => watchers.delete(look))
        }),
      set: (vm: VmId, policy: EnvironmentPolicy) =>
        Effect.gen(function* () {
          const next = `${fileOf(vm)}.next`
          yield* fs.writeFileString(next, yield* Schema.encodeEffect(PolicyFile)(policy), { mode: 0o600 })
          yield* fs.rename(next, fileOf(vm))
          policies.set(vm, policy)
          yield* changed
        }).pipe(writing.withPermits(1), Effect.uninterruptible),
      remove: (vm: VmId) =>
        Effect.gen(function* () {
          policies.delete(vm)
          yield* changed
          yield* fs.remove(fileOf(vm), { force: true })
        }).pipe(writing.withPermits(1), Effect.uninterruptible)
    }
  })

export type Policies = Effect.Success<ReturnType<typeof openPolicies>>
