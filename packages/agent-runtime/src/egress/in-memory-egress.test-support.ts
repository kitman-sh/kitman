import type { PushedImage } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { type EgressControl, EgressUnavailable } from './control'
import type { EnvironmentPolicy, VmId } from './policy'
import type { RefusedHost } from './refusal'
import type { EnvironmentSecretRefusal } from './secret-refusals'

/** An Egress that only keeps the policies it is given, for tests of what tells it of VMs. */
export const makeInMemoryEgress = () => {
  const policies = new Map<VmId, EnvironmentPolicy>()
  const refusedHosts = new Map<VmId, readonly RefusedHost[]>()
  const binding = { address: '127.0.0.1:20100', token: 'a'.repeat(64) }
  /** What a test has it say it refused. */
  const refusals = new Map<VmId, readonly EnvironmentSecretRefusal[]>()
  /** What a test has it say was pushed. */
  const pushedImages = new Map<VmId, readonly PushedImage[]>()
  let answers = true
  let starts = 1

  const answering = <A>(answer: () => A) =>
    Effect.suspend(() =>
      answers ? Effect.sync(answer) : Effect.fail(new EgressUnavailable({ reason: 'it is stopped' }))
    )

  const control: EgressControl = {
    version: answering(() => ({ control: 2, swapsSecrets: true, bindsToRepositories: true })),
    binding: answering(() => binding),
    start: answering(() => `start-${starts}`),
    policies: answering(() => [...policies.keys()]),
    policy: vm => answering(() => policies.get(vm)),
    refusedHosts: vm => answering(() => refusedHosts.get(vm) ?? []),
    setPolicy: (vm, policy) => answering(() => void policies.set(vm, policy)),
    secretRefusals: vm => answering(() => refusals.get(vm) ?? []),
    pushedImages: vm => answering(() => pushedImages.get(vm) ?? []),
    removePolicy: vm => answering(() => void policies.delete(vm))
  }

  return {
    control,
    binding,
    policies,
    refusals,
    refusedHosts,
    pushedImages,
    stop: Effect.sync(() => void (answers = false)),
    start: Effect.sync(() => {
      if (!answers) starts += 1
      answers = true
    })
  }
}
