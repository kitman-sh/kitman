import type { RunnerSettings } from '@kitman/core'
import { decodeJsonStringSync } from '@kitman/core/json'
import type { RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Effect from 'effect/Effect'
import { storeAgentCredential } from './auth'
import { generateAgentKeyPair } from './mcp-auth'
import { fakeFetch } from './test-support'

export const apiUrl = 'https://api.kitman.test'

export const at = '2026-10-25T00:00:00.000Z'

export const personalRunner = {
  id: 'runner-1',
  workspaceId: 'ws-1',
  agentIdentityId: 'agent-1',
  credentialHostId: 'host-1',
  ownership: { kind: 'personal', ownerUserId: 'user-1' },
  teamGrantIds: [],
  name: 'laptop',
  status: 'active',
  state: { kind: 'online' },
  credentialStatus: 'active',
  labels: ['kitman-runner', 'kitman-loop', 'herdr'],
  createdAt: at,
  updatedAt: at
}

export const defaultSettings: Omit<RunnerSettings, 'failedWorkspaceRetentionHours'> = {
  ioConcurrency: 1,
  computeConcurrency: 1,
  priority: 'normal',
  sandbox: 'srt',
  checkSandbox: null,
  dockerImage: null,
  checkHosts: [],
  checkDockerImage: null,
  checkRegistryImage: null,
  memoryGib: 'auto',
  cpuCores: 'auto',
  previousHarnesses: []
}

/** Kitman answering the Runner's heartbeat with these settings. */
export const withSettings =
  (settings: (nth: number) => Partial<typeof defaultSettings>) => (route: string, nth: number) =>
    route === 'POST /v1/runners/runner-1/heartbeat'
      ? Response.json({ ...personalRunner, settings: { ...defaultSettings, ...settings(nth) } })
      : undefined

export const replica = { id: 'replica-1', runnerId: 'runner-1', workspaceId: 'ws-1', status: 'active', name: 'replica' }

export type Call = { readonly route: string; readonly authorization: string | null; readonly body?: unknown }

/** Kitman as runner-1's Runner sees it; `answer` replaces the answer to the `nth` call of a route. */
export const fakeKitman = (answer: (route: string, nth: number) => Response | undefined = () => undefined) => {
  const calls: Call[] = []

  const respond = (index: number, route: string, authorization: string | null, text: string) => {
    // The token endpoint takes a form.
    if (text.startsWith('{')) calls[index] = { route, authorization, body: decodeJsonStringSync(text) }

    const answered = answer(route, calls.slice(0, index + 1).filter(call => call.route === route).length)

    if (answered !== undefined) return answered

    if (route === 'POST /v1/runners/runner-1/heartbeat') return Response.json(personalRunner)

    if (route.startsWith('POST /v1/runners/runner-1/replicas')) return Response.json(replica)

    return new Response(`no route for ${route}`, { status: 404 })
  }

  const fetch = fakeFetch((url, init) => {
    const request = new Request(url, init)
    const route = `${request.method} ${new URL(request.url).pathname}`

    // Recorded when sent: a request the CLI abandons can finish reading its body after a later one.
    const authorization = request.headers.get('authorization')
    const index = calls.push({ route, authorization }) - 1

    return request.text().then(text => respond(index, route, authorization, text))
  })

  return { calls, fetch }
}

export const storeRunnerCredential = Effect.gen(function* () {
  const keyPair = yield* generateAgentKeyPair

  yield* storeAgentCredential(apiUrl, 'herdr-runner:runner-1', {
    agentId: 'agent-1',
    hostId: 'host-1',
    privateKeyJwk: keyPair.privateKeyJwk,
    publicKeyJwk: keyPair.publicKeyJwk
  })
})

export type HostProbe = (command: string, args: readonly string[]) => Effect.Effect<boolean>

/** A host with what srt needs and no docker daemon. */
export const srtHost: HostProbe = command => Effect.succeed(command !== 'docker')

const unexpected = (call: string) => () => Effect.die(`the Runner made an unexpected ${call} call`)

/** A Runner RPC that has no work. */
export const idleRunnerRpc: RunnerRpcClient = {
  claim: () => Effect.never,
  heartbeat: () => Effect.succeed({ settled: false }),
  complete: () => Effect.void,
  release: () => Effect.void,
  knownEvidence: unexpected('knownEvidence'),
  resolveChecks: unexpected('resolveChecks'),
  holdConstraints: unexpected('holdConstraints'),
  networkHosts: unexpected('networkHosts'),
  createRunFile: unexpected('createRunFile'),
  runFileParts: unexpected('runFileParts'),
  completeRunFile: unexpected('completeRunFile'),
  bundle: unexpected('bundle'),
  settledRuns: () => Effect.succeed([]),
  settledRunStates: () => Effect.succeed([]),
  workUnitHolds: () => Effect.succeed([]),
  reportSteer: () => Effect.void,
  reportSizes: () => Effect.void,
  reportEnvironments: () => Effect.void,
  appendTranscript: () => Effect.void,
  createCheckpointFile: unexpected('createCheckpointFile'),
  checkpointFileParts: unexpected('checkpointFileParts'),
  completeCheckpointFile: unexpected('completeCheckpointFile'),
  saveCheckpoint: () => Effect.void,
  resumeCheckpoint: () => Effect.undefined,
  settledCheckpoints: Effect.succeed([]),
  forgetCheckpoints: () => Effect.void,
  commandRepositories: unexpected('commandRepositories'),
  forgeAccess: () => Effect.undefined,
  repositoryFetchAccess: () => Effect.undefined,
  checkpointCleanupAccess: () => Effect.undefined,
  listen: () => Effect.never
}
