import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { runEffect } from './commands'
import { cliTest, failureMessage, logged, makeDir, readText, writeText } from './test-support'

const kit = (root: string) =>
  Effect.gen(function* () {
    yield* makeDir(`${root}/kit`)
    yield* writeText(`${root}/kit/package.json`, '{ "name": "outlined", "type": "module" }')
    yield* writeText(
      `${root}/kit/kitman.config.ts`,
      `import { ask, defineKit, defineLoop, verify } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'

const gate = defineLoop({
  id: 'gate',
  run: input =>
    Effect.gen(function* () {
      const gate = yield* verify('gate', {})

      if (!gate.passed) return { status: 'failed' }

      return { status: 'passed' }
    })
})

export default defineKit({ loops: [gate] })
`
    )

    return `${root}/kit`
  })

describe('kitman loop outline', () => {
  it.live('prints a Loop read from a Kit as an indented list', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* runEffect(['loop', 'outline', 'gate', yield* kit(root)])

        expect(yield* logged).toBe(
          [
            '- verify gate  (kitman.config.ts:8)',
            '- branch  (kitman.config.ts:10)',
            '  - !gate.passed:',
            '    - end failed  (kitman.config.ts:10)',
            '- end passed  (kitman.config.ts:12)'
          ].join('\n')
        )
      })
    )
  )

  it.live('writes a Mermaid diagram with --mermaid', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const out = `${root}/gate.mmd`

        yield* runEffect(['loop', 'outline', 'gate', yield* kit(root), '--mermaid', '--out', out])

        expect(yield* readText(out)).toBe(
          [
            'flowchart TD',
            '  start(["gate"])',
            '  n1["verify gate"]',
            '  n2{"branch"}',
            '  n3(["end failed"])',
            '  n4(["end passed"])',
            '  start --> n1',
            '  n1 --> n2',
            '  n2 -->|"!gate.passed"| n3',
            '  n2 -->|"otherwise"| n4',
            ''
          ].join('\n')
        )
      })
    )
  )

  it.live('names the Loops a Kit has when it has no such Loop', () =>
    cliTest(root =>
      Effect.gen(function* () {
        const directory = yield* kit(root)

        expect(yield* failureMessage(runEffect(['loop', 'outline', 'land', directory]))).toBe(
          `The Kit in ${directory} has no Loop land; it has gate`
        )
      })
    )
  )
})
