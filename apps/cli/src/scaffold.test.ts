import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as TestConsole from 'effect/testing/TestConsole'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, readText } from './test-support'

describe('kitman init --kit', () => {
  it.live('scaffolds a defineKit project with a Loop of two Steps, a test that scripts one, and a pipeline', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* writeUserConfig({ apiUrl: 'https://kitman.acme.test', activeWorkspaceId: 'workspace-1' })
        yield* runEffect(['init', '--kit', `${root}/acme-loops`])

        const manifest = decodeJsonStringSync(yield* readText(`${root}/acme-loops/package.json`))

        expect(manifest).toMatchObject({
          name: 'acme-loops',
          scripts: { test: 'bun test' },
          dependencies: { '@kitman-sh/sdk': 'latest', '@kitman-sh/cli': 'latest', effect: '^4.1.2' }
        })
        expect(yield* readText(`${root}/acme-loops/kitman.config.ts`)).toContain('export default defineKit({')
        const loop = yield* readText(`${root}/acme-loops/loops/fix.ts`)

        expect(loop).toContain("export const fixed = step('fixed'")
        expect(loop).toContain("export const checked = step('checked'")
        expect(loop).toContain("name: 'fixes'")
        expect(yield* readText(`${root}/acme-loops/loops/fix.test.ts`)).toContain('fixed: fixed.succeeded(')
        expect(yield* readText(`${root}/acme-loops/.gitlab-ci.yml`)).toContain(
          'KITMAN_API_URL: https://kitman.acme.test\n  KITMAN_WORKSPACE_ID: workspace-1'
        )
        expect(yield* readText(`${root}/acme-loops/README.md`)).toContain('kitman deploy bind --branch main')
        expect(yield* failureMessage(runEffect(['init', '--kit', `${root}/acme-loops`]))).toContain('already exists')
      })
    )
  )
})

describe('kitman loop fork', () => {
  it.live('scaffolds a Kit that forks a Loop by replacing its first Step, and lists the Steps it calls', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* runEffect(['loop', 'fork', 'tidy', `${root}/ours`])

        expect(decodeJsonStringSync(yield* readText(`${root}/ours/package.json`))).toMatchObject({
          dependencies: { '@kitman-sh/software-engineering': 'latest' }
        })
        const config = yield* readText(`${root}/ours/kitman.config.ts`)

        expect(config).toContain("...loops['tidy']")
        expect(config).toContain('provide: steps.surveyed.layer(payload => shippedSurveyed(payload))')
        expect(config).toContain('//   steps.surveyed\n//   steps.tidied\n//   steps.opened\n')
        expect(yield* TestConsole.logLines).toContainEqual(
          'tidy calls these Steps; the fork replaces the first of its own:\n  surveyed\n  tidied\n  opened'
        )
        expect(yield* failureMessage(runEffect(['loop', 'fork', 'nope', `${root}/nope`]))).toContain(
          '@kitman-sh/software-engineering has no Loop nope'
        )
      })
    )
  )

  it.live('spreads a Loop that defines no Step of its own', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* runEffect(['loop', 'fork', 'file-tasks', `${root}/ours`])

        expect(yield* readText(`${root}/ours/kitman.config.ts`)).toContain(
          'file-tasks defines no Step of its own to replace'
        )
      })
    )
  )
})
