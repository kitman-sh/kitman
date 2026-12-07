import { describe, expect, layer } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { databaseBefore } from './migration-test-support'
import { resolveCutoverConfiguration, resolvePreCutoverConfiguration, seedPreCutover } from './mission-cutover-fixture'
import { testPostgresUrl } from './test-postgres'

const contract = testPostgresUrl === undefined ? describe.skip : describe

/** The Mission rename, so the scratch database holds the shape the seed is written in. */
const latest = '20261207104805_mission_rename'

contract('pre-cutover seed and resolution harness', () => {
  layer(databaseBefore(latest), { timeout: 120_000 })(it => {
    it.effect(
      "resolves the Team's release trigger, the Project-layer default and the disabled project-update start",
      () =>
        Effect.gen(function* () {
          yield* seedPreCutover

          const resolved = yield* resolvePreCutoverConfiguration

          expect(resolved.releaseTriggers).toEqual({
            'cutover-core': { trigger: 'mission', layer: 'team' },
            'cutover-web': { trigger: 'merge', layer: 'workspace' }
          })

          expect(resolved.inputDefaults['mission-update cutover-core cutover-launch -']).toEqual({
            input: { audience: 'project', tone: 'plain' },
            sources: [
              { field: 'audience', layer: 'mission' },
              { field: 'tone', layer: 'workspace' }
            ]
          })
          expect(resolved.inputDefaults['mission-update cutover-core - -']).toEqual({
            input: { audience: 'team', tone: 'plain' },
            sources: [
              { field: 'audience', layer: 'team' },
              { field: 'tone', layer: 'workspace' }
            ]
          })
          expect(resolved.inputDefaults['mission-update cutover-web cutover-launch mission']).toEqual({
            input: { audience: 'project', tone: 'upbeat' },
            sources: [
              { field: 'audience', layer: 'mission' },
              { field: 'tone', layer: 'mission', when: 'mission' }
            ]
          })

          expect(resolved.starts).toEqual({
            'mission-update cutover-core mission': false,
            'mission-update cutover-web mission': true
          })

          // Read by Mission names, the unconverted seed resolves differently, so a value the cutover missed shows.
          const unconverted = yield* resolveCutoverConfiguration('mission')

          expect(unconverted.releaseTriggers['cutover-core']).toEqual({ trigger: 'project', layer: 'team' })
          expect(unconverted.inputDefaults['mission-update cutover-core cutover-launch -']).toEqual({
            input: {},
            sources: []
          })
          expect(unconverted.starts['mission-update cutover-core mission']).toBe(true)
        })
    )
  })
})
