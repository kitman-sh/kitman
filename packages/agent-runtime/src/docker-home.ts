import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { trustClaudeWorkspace } from './claude-workspace-trust'
import type { HarnessAdapter } from './harness-adapters'
import { rememberedKeyEnd } from './harness-keys'

/**
 * A docker attempt's home starts empty, and there Claude Code and Codex stop at a first-run screen, reporting no status,
 * until someone answers it. Kitman made the workspace, and the Step's Secrets are its login.
 */
export const prepareDockerHome = (input: {
  readonly adapter: HarnessAdapter
  readonly home: string
  readonly workspace: string
  /** Claude Code is given it with `--add-dir`, so it is trusted with the workspace. */
  readonly configDir: string
  readonly environment: Readonly<Record<string, string>>
  /** In `vm`, Codex authenticates with its `env_key` placeholder instead of writing `auth.json`. */
  readonly sandbox?: 'docker' | 'vm'
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { ANTHROPIC_API_KEY: anthropicKey, OPENAI_API_KEY: openaiKey } = input.environment

    if (input.adapter.id === 'claude') {
      yield* fs.writeFileString(
        `${input.home}/.claude.json`,
        encodeJsonStringSync({
          hasCompletedOnboarding: true,
          ...(anthropicKey === undefined
            ? undefined
            : { customApiKeyResponses: { approved: [anthropicKey.slice(rememberedKeyEnd)], rejected: [] } })
        }),
        { mode: 0o600 }
      )
      yield* trustClaudeWorkspace(input.home, input.workspace)
      yield* trustClaudeWorkspace(input.home, input.configDir)
    }

    if (input.adapter.id === 'codex') {
      if (input.sandbox === 'vm') {
        yield* fs.makeDirectory(`${input.home}/.codex`, { recursive: true })
        yield* fs.writeFileString(
          `${input.home}/.codex/config.toml`,
          `[projects.${encodeJsonStringSync(input.workspace)}]\ntrust_level = "trusted"\n`,
          { mode: 0o600 }
        )
      } else if (openaiKey !== undefined) {
        yield* fs.makeDirectory(`${input.home}/.codex`, { recursive: true })
        yield* fs.writeFileString(
          `${input.home}/.codex/auth.json`,
          encodeJsonStringSync({ auth_mode: 'apikey', OPENAI_API_KEY: openaiKey }),
          { mode: 0o600 }
        )
      }
    }
  })
