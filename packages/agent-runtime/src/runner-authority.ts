import { generateCa, validateCaPair } from '@anthropic-ai/sandbox-runtime/dist/sandbox/mitm-ca.js'
import { sha256Hex } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runnerDataLayout } from './runner-storage'

export type RunnerAuthority = {
  /** In PEM, for the Runner's Environments to trust. */
  readonly certificate: string
  /** In PEM. It never leaves the Runner's machine, nor enters an Environment. */
  readonly key: string
}

const validityDays = 825

const renewedWithin = Duration.days(30)

/** Where Runner `runnerId` keeps its authorities under the Runner's data directory. */
export const runnerAuthorityDirectory = (dataDir: string, runnerId: string) =>
  `${runnerDataLayout(dataDir).authorities}/${runnerId}`

const authorityIn = (pem: string): RunnerAuthority => {
  const [certificate = '', key = ''] = pem.split(/(?<=-----END CERTIFICATE-----\r?\n)/u)

  return { certificate, key }
}

/** Names `certificate`, in PEM, among those of a Runner's authorities. */
export const certificateId = (certificate: string) => sha256Hex(certificate.trim())

const authorityNumbers = (names: readonly string[]) =>
  names.flatMap(name => /^(\d+)\.pem$/u.exec(name)?.[1] ?? []).map(Number)

/** Whether `authority` is whole and has more than `renewedWithin` left. */
const isUsable = ({ certificate, key }: RunnerAuthority) =>
  Effect.map(Clock.currentTimeMillis, now => {
    const pair = validateCaPair(certificate, key)

    return pair.ok && pair.notAfter.getTime() - now > Duration.toMillis(renewedWithin)
  })

/** The authority in `directory` whose certificate has the id `trusted`, which may be older than the one in use. */
export const authorityWith = (directory: string, trusted: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (!(yield* fs.exists(directory))) return undefined

    for (const number of authorityNumbers(yield* fs.readDirectory(directory)).toSorted((a, b) => b - a)) {
      const kept = authorityIn(yield* fs.readFileString(`${directory}/${number}.pem`))

      if (certificateId(kept.certificate) === trusted) return kept
    }

    return undefined
  })

/**
 * The certificate authority a Runner keeps in `directory`, made or renewed when needed. Each is a numbered file with the
 * certificate and its key, never changed or replaced, so every process of the Runner uses the same one. The one before
 * stays: running Environments may trust it.
 */
export const runnerAuthority = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 })

    const latest = Math.max(0, ...authorityNumbers(yield* fs.readDirectory(directory)))

    if (latest > 0) {
      const kept = authorityIn(yield* fs.readFileString(`${directory}/${latest}.pem`))

      if (yield* isUsable(kept)) return kept
    }

    const { certPem, keyPem } = yield* Effect.sync(() => generateCa({ cn: 'Kitman Runner', validityDays }))
    const made = `${directory}/${latest + 1}.pem`
    const staging = yield* fs.makeTempDirectoryScoped({ directory, prefix: '.making-' })
    yield* fs.writeFileString(`${staging}/authority`, `${certPem.trim()}\n${keyPem.trim()}\n`, { mode: 0o600 })

    // A link, unlike a rename, never replaces one that another process made meanwhile.
    yield* fs
      .link(`${staging}/authority`, made)
      .pipe(Effect.catchReason('PlatformError', 'AlreadyExists', () => Effect.void))

    return authorityIn(yield* fs.readFileString(made))
  }).pipe(Effect.scoped)

/** The authority in `directory` whose certificate has the id `trusted`, or the one in use when none has. */
export const runnerAuthorityTrusted = (directory: string, trusted: string | undefined) =>
  Effect.gen(function* () {
    const kept = trusted === undefined ? undefined : yield* authorityWith(directory, trusted)

    return kept ?? (yield* runnerAuthority(directory))
  })
