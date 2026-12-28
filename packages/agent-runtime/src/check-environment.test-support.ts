import type { ReportedEnvironmentEnd } from '@kitman/core/runner-environment'
import * as Effect from 'effect/Effect'
import type { verifying } from './check-engine.test-support'

export type Options = Parameters<typeof verifying>[0]

interface EnvironmentReporter {
  readonly report: (send: (ends: ReadonlyArray<ReportedEnvironmentEnd>) => Effect.Effect<void>) => Effect.Effect<void>
}

/** What `environments` has to report of how they ended, which it then has reported. */
export const reportedBy = (environments: EnvironmentReporter) =>
  Effect.gen(function* () {
    const reported: ReportedEnvironmentEnd[] = []
    yield* environments.report(ends => Effect.sync(() => void reported.push(...ends)))

    return reported
  })

const gib = 1024 ** 3

export const budget = {
  cpuCores: 2.71,
  cpuQuotaPercent: 271,
  workers: 2,
  memoryHighBytes: 4 * gib,
  memoryMaxBytes: 4.2 * gib,
  nodeMaxOldSpaceMb: 3072,
  containerNanoCpus: 2.71e9,
  containerMemoryBytes: 4.2 * gib
}

export const none = { main: {}, feature: {} }

/** What Docker prints for an image of a registry that Egress refuses. */
export const refusal = (host: string) =>
  `Error response from daemon: failed to resolve reference "${host}/a:1": failed to do request: Head "https://${host}/v2/a/manifests/1": read tcp 100.96.0.2:49024->198.18.0.2:443: read: connection reset by peer`

export const passing = { name: 'test', command: 'echo ok; echo again >&2' }

export const failing = { name: 'lint', command: 'cat feature.txt && exit 3' }

export const sandboxed = { name: 'sandbox', command: 'printf "$KITMAN_CHECK_SANDBOX"' }
