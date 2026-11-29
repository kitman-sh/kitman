import type { DetectedHarnessId, RunnerHarnessUnavailable } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import { optionalEnv } from './env'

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
    keys: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'],
    login: 'run `claude` and log in'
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

/** Which of Pi, Claude Code, Codex and Antigravity this machine has installed and logged in, and what the others lack. */
export const detectHarnesses: Effect.Effect<HarnessDetection, never, FileSystem.FileSystem | Path.Path> = Effect.gen(
  function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = (yield* optionalEnv('HOME')) ?? '/'
    const searchPath = ((yield* optionalEnv('PATH')) ?? '').split(':').filter(Boolean)
    const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))

    const any = <A>(items: readonly A[], test: (item: A) => Effect.Effect<boolean>) =>
      Effect.map(Effect.findFirst(items, test), Option.isSome)

    const loginFound = (login: DetectableHarness['logins'][number]) =>
      Effect.gen(function* () {
        const file = path.join(home, login.path)

        if (!(yield* exists(file))) return false

        if (login.contains === undefined) return true

        return (yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))).includes(login.contains)
      })

    const harnesses: DetectedHarnessId[] = []
    const unavailable: RunnerHarnessUnavailable[] = []

    for (const harness of detectable) {
      const binary = harness.binary ?? harness.id

      if (!(yield* any(searchPath, dir => exists(path.join(dir, binary))))) {
        unavailable.push({ harness: harness.id, missing: [`\`${binary}\` is not installed`] })
        continue
      }

      const loggedIn =
        (yield* any(harness.keys, key => Effect.map(optionalEnv(key), Boolean))) ||
        (yield* any(harness.logins, loginFound))

      if (loggedIn) harnesses.push(harness.id)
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
