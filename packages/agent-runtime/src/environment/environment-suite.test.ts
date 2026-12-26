import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { type EngineReleaseValue, pinnedEngine } from './engine-release'
import { EnvironmentSuiteRecord, recordedPin } from './environment-suite'
import committed from './environment-suite.json'

const record = Effect.runSync(Schema.decodeUnknownEffect(EnvironmentSuiteRecord)(committed))

const recorded = { version: record.version, archives: record.archives }

const withHash = (architecture: 'x64' | 'arm64'): EngineReleaseValue => ({
  ...pinnedEngine,
  archives: { ...pinnedEngine.archives, [architecture]: { url: 'https://example.com/engine', sha256: '0'.repeat(64) } }
})

describe('the environment suite record', () => {
  it('is of the pinned Engine', () => {
    expect(
      recordedPin(pinnedEngine),
      'The pinned Engine has not passed its suite: run `bun run test:environments` on a machine with KVM and commit environment-suite.json'
    ).toEqual(recorded)
    expect(Object.keys(record.archives)).toContain(record.architecture)
  })

  it.each([
    { change: 'version', release: { ...pinnedEngine, version: `${pinnedEngine.version}-other` } },
    { change: 'x64 hash', release: withHash('x64') },
    { change: 'arm64 hash', release: withHash('arm64') }
  ])('is not of an Engine with another $change', ({ release }) => {
    expect(recordedPin(release)).not.toEqual(recorded)
  })
})
