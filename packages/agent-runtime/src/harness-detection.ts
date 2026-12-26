import type { DetectedHarnessId, RunnerHarnessUnavailable } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { claudeSubscriptionVariable, optionalEnv } from './env'

type DetectableHarness = {
  readonly id: DetectedHarnessId
  /** Its executable, where that is not its id. */
  readonly binary?: string
  readonly name: string
  /** Files under the home directory that hold the harness's own login; `contains` when the file must mention it. */
  readonly logins: readonly { readonly path: string; readonly contains?: string }[]
  /** Provider keys the harness signs in with from its environment. */
  readonly keys: readonly string[]
  readonly login: string
  /** Set where srt on Linux takes less than `logins` and `keys`: what signs the harness in there, and how to get it. */
  readonly inLinuxSrt?: Pick<DetectableHarness, 'logins' | 'keys' | 'login'>
}

const detectable: readonly DetectableHarness[] = [
  {
    id: 'pi',
    name: 'Pi',
    logins: [{ path: '.pi/agent/auth.json' }],
    keys: ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    login: 'run `pi` and `/login`'
  },
  {
    id: 'claude',
    name: 'Claude Code',
    // The keychain holds the macOS login; `.claude.json` records the account either way.
    logins: [{ path: '.claude/.credentials.json' }, { path: '.claude.json', contains: '"oauthAccount"' }],
    keys: ['ANTHROPIC_API_KEY', claudeSubscriptionVariable],
    login: 'run `claude` and log in',
    // A Step in srt reads no subscription login from the operator's files, only a Console API key.
    inLinuxSrt: {
      logins: [{ path: '.claude.json', contains: '"primaryApiKey"' }],
      keys: ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', claudeSubscriptionVariable],
      login: `run \`claude setup-token\` and set ${claudeSubscriptionVariable} for the Runner, or set ANTHROPIC_API_KEY`
    }
  },
  {
    id: 'codex',
    name: 'Codex',
    logins: [{ path: '.codex/auth.json' }],
    keys: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    login: 'run `codex login`'
  },
  {
    id: 'antigravity',
    binary: 'agy',
    name: 'Antigravity',
    // Its Google login is in the OS keyring; the onboarding it finishes after signing in is the file that shows it.
    logins: [{ path: '.gemini/antigravity-cli/cache/onboarding.json', contains: '"onboardingComplete": true' }],
    keys: [],
    login: 'run `agy` and sign in with Google'
  }
]

export type HarnessDetection = {
  readonly harnesses: readonly DetectedHarnessId[]
  readonly unavailable: readonly RunnerHarnessUnavailable[]
}

const exists = (file: string) =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap(fs => fs.exists(file)),
    Effect.orElseSucceed(() => false)
  )

const any = <A, R>(items: readonly A[], test: (item: A) => Effect.Effect<boolean, never, R>) =>
  Effect.map(Effect.findFirst(items, test), Option.isSome)

/** Whether one of `keys` is set or one of `logins` is there. */
const signedIn = ({ keys, logins }: Pick<DetectableHarness, 'keys' | 'logins'>) =>
  Effect.gen(function* () {
    if (yield* any(keys, key => Effect.map(optionalEnv(key), Boolean))) return true
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = (yield* optionalEnv('HOME')) ?? '/'

    return yield* any(logins, ({ path: login, contains }) =>
      Effect.gen(function* () {
        const file = path.join(home, login)

        if (!(yield* exists(file))) return false

        if (contains === undefined) return true

        return (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).includes(contains)
      })
    )
  })

const installed = ({ id, binary = id }: DetectableHarness) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const searchPath = ((yield* optionalEnv('PATH')) ?? '').split(':').filter(Boolean)

    return yield* any(searchPath, dir => exists(path.join(dir, binary)))
  })

/** `detection` with only the Harnesses that have a login srt on Linux gives a Step, and what the others lack. */
export const withLinuxSrtLogins = (detection: HarnessDetection) =>
  Effect.gen(function* () {
    const lacking: RunnerHarnessUnavailable[] = []

    for (const harness of detectable) {
      const { id, name, inLinuxSrt } = harness

      if (inLinuxSrt !== undefined && (yield* installed(harness)) && !(yield* signedIn(inLinuxSrt)))
        lacking.push({ harness: id, missing: [`${name} has no login it can use in srt: ${inLinuxSrt.login}`] })
    }

    const lacks = (id: string) => lacking.some(entry => entry.harness === id)

    return {
      harnesses: detection.harnesses.filter(harness => !lacks(harness)),
      unavailable: [...detection.unavailable.filter(entry => !lacks(entry.harness)), ...lacking]
    } satisfies HarnessDetection
  })

/** Which of Pi, Claude Code, Codex and Antigravity this machine has installed and logged in, and what the others lack. */
export const detectHarnesses: Effect.Effect<HarnessDetection, never, FileSystem.FileSystem | Path.Path> = Effect.gen(
  function* () {
    const harnesses: DetectedHarnessId[] = []
    const unavailable: RunnerHarnessUnavailable[] = []

    for (const harness of detectable) {
      if (!(yield* installed(harness))) {
        unavailable.push({ harness: harness.id, missing: [`\`${harness.binary ?? harness.id}\` is not installed`] })
        continue
      }

      if (yield* signedIn(harness)) harnesses.push(harness.id)
      else
        unavailable.push({
          harness: harness.id,
          missing: [
            `${harness.name} is not logged in: ${harness.login}${harness.keys[0] === undefined ? '' : `, or set ${harness.keys[0]}`}`
          ]
        })
    }

    return { harnesses, unavailable }
  }
)
