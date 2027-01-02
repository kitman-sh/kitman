import * as BunServices from '@effect/platform-bun/BunServices'
import type { CaptureWorkUnit } from '@kitman/core'
import { Compression } from '@kitman/core/compression'
import { captureCache } from '@kitman/agent-runtime/capture-cache'
import { captureExecutor } from '@kitman/agent-runtime/capture-executor'
import { surfaceForge } from '@kitman/agent-runtime/surface.test-support'
import { describe, expect } from 'bun:test'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import { first, oneRound, test } from './look.test-support'

const runnerServices = Layer.mergeAll(
  BunServices.layer,
  Compression.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KITMAN_SURFACE_READY_TIMEOUT_MS: '1500' } }))
)

describe("Look in Build's rally, with a Surface a Runner brings up", () => {
  test('goes on with one major naming the stage when a Runner cannot get the head ready', () =>
    Effect.gen(function* () {
      const forge = yield* surfaceForge(
        `{
          surfaces: {
            web: {
              up: { command: 'exec sleep 300' },
              ready: { command: 'sh ready.sh' },
              ports: ['PORT'],
              address: 'http://localhost:$PORT/',
              paths: ['apps/web/**'],
              capture: { command: 'exit 9' }
            }
          }
        }`,
        {
          base: { 'ready.sh': 'exit 0\n' },
          change: () => ({ 'ready.sh': 'exit 1\n' })
        }
      )

      const rootDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'kitman-look-' })

      const work: CaptureWorkUnit = {
        kind: 'capture',
        id: 'attempt-1',
        workspaceId: 'workspace-1',
        runId: 'run-1',
        stepKey: `${first}/head`,
        attempt: 1,
        lease: {
          leaseOwnerId: 'runner-a',
          runnerReplicaId: 'replica-a',
          leaseId: 'lease-1',
          attempt: 1,
          fencingToken: '1',
          capacitySlot: 'slot-1',
          leaseExpiresAt: '2999-01-01T00:00:00.000Z',
          lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
        },
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: 'demo',
          repositoryUrl: forge.origin,
          defaultTargetBranch: 'main'
        },
        capture: { surface: forge.ref, targets: [{ id: 'settings', locator: {} }] }
      }

      const outcome = yield* captureExecutor({
        surfaces: {
          rootDir,
          approvedSurface: () => Effect.succeed(forge.definition),
          prepareSecrets: () => Effect.die('the Surface names no Secrets')
        },
        checkBaseline: () => Effect.void,
        approveBaseline: () => Effect.die('a capture of the head asks for no baseline'),
        cache: captureCache({ directory: `${rootDir}/captures`, maxBytes: 0 }),
        sandbox: () => 'host',
        runFiles: {
          createRunFile: () => Effect.die('nothing was captured'),
          runFileParts: () => Effect.die('nothing was captured'),
          completeRunFile: () => Effect.die('nothing was captured')
        },
        storage: HttpClient.make(() => Effect.die('nothing was captured'))
      })(work)

      if (outcome.status !== 'completed' || outcome.capture?.surface.status !== 'not_up')
        throw new Error(`The Runner brought it up: ${JSON.stringify(outcome)}`)

      const { stage, problem } = outcome.capture.surface
      const { look, raised, body, output } = yield* oneRound({ more: { broughtUp: { web: { stage, problem } } } })

      expect(look.outcome).toBe('not-up')
      expect(raised).toEqual([['surface:web/*/*/not_up', 'major']])
      expect(look.findings[0]?.detail).toContain('at the stage ready')
      expect(body).toContain('It did not come up at the stage ready.')
      expect(output.changeRequest.id).toBe('cr-1')
    }).pipe(Effect.scoped, Effect.provide(runnerServices)))
})
