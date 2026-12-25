import * as Schema from 'effect/Schema'
import type { EngineReleaseValue } from './engine-release'

/** The run of the environment suite that allows the pinned Engine, kept beside the pin by `bun run test:environments`. */
export const EnvironmentSuiteRecord = Schema.Struct({
  version: Schema.String,
  /** The sha256 of each architecture's archive. */
  archives: Schema.Record(Schema.String, Schema.String),
  date: Schema.String,
  /** The one architecture of `archives` the suite ran on. */
  architecture: Schema.String,
  cases: Schema.NonEmptyArray(Schema.String)
})

export type EnvironmentSuiteRecord = typeof EnvironmentSuiteRecord.Type

export const environmentSuiteRecordFile = new URL('./environment-suite.json', import.meta.url).pathname

/** What a record must repeat of the Engine it was made with. */
export const recordedPin = ({ version, archives }: EngineReleaseValue) => ({
  version,
  archives: Object.fromEntries(Object.entries(archives).map(([architecture, { sha256 }]) => [architecture, sha256]))
})
