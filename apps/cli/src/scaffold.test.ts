import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { cliTest, failureMessage, readText } from './test-support'

describe('kitman init --kit', () => {
  it.live('scaffolds a defineKit project with an example Loop, its test, and a pipeline for the active Workspace', () =>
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
        expect(yield* readText(`${root}/acme-loops/loops/greet.ts`)).toContain("checks: [{ name: 'greets'")
        expect(yield* readText(`${root}/acme-loops/loops/greet.test.ts`)).toContain('testLoop(greet')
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
  it.live('scaffolds a Kit that spreads a Loop from @kitman-sh/software-engineering', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* runEffect(['loop', 'fork', 'tidy', `${root}/ours`])

        expect(decodeJsonStringSync(yield* readText(`${root}/ours/package.json`))).toMatchObject({
          dependencies: { '@kitman-sh/software-engineering': 'latest' }
        })
        expect(yield* readText(`${root}/ours/kitman.config.ts`)).toContain("...loops['tidy']")
        expect(yield* failureMessage(runEffect(['loop', 'fork', 'nope', `${root}/nope`]))).toContain(
          '@kitman-sh/software-engineering has no Loop nope'
        )
      })
    )
  )
})
