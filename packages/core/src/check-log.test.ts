import { describe, expect, it } from 'vitest'
import { alignCheckLogColumns, makeCheckLogNormalizer } from './check-log'

/** The widest command of platform:quality's `bun run --parallel`, which every other command is padded to. */
const widest =
  'bun run --filter @kitman-sh/software-engineering test && bun run --filter @kitman/npm-release test && bun run --filter @kitman/loop-docs test'

const padded = (command: string) => command.padEnd(widest.length)

const normalized = (lines: readonly string[]) => lines.map(makeCheckLogNormalizer())

describe('makeCheckLogNormalizer', () => {
  it('removes colour codes', () => {
    expect(normalized(['\u001b[31m\u001b[1mFAIL\u001b[22m\u001b[39m src/a.test.ts'])).toEqual(['FAIL src/a.test.ts'])
  })

  it('removes window title and hyperlink sequences', () => {
    expect(normalized(['\u001b]8;;https://kitman.dev\u0007link\u001b]8;;\u0007 done'])).toEqual(['link done'])
  })

  it("collapses a parallel command's padding once a line has shown its width, the command's own spaces kept", () => {
    expect(
      normalized([
        `${padded('bun run test:vitest')} |      \u001b[33m✓\u001b[39m filters by each display state exactly`,
        `${padded('bun run test:vitest')} |      ✓ keeps the last page`
      ])
    ).toEqual([
      `${padded('bun run test:vitest')} |      ✓ filters by each display state exactly`,
      'bun run test:vitest |      ✓ keeps the last page'
    ])
  })

  it("collapses the padding of gitlab-ci-local's and turbo's columns", () => {
    expect(
      normalized([
        `platform:quality > ${'bun run test:export-public'.padEnd(40)} | ok`,
        `platform:quality > ${'bun run test:export-public'.padEnd(40)} | done`,
        'web     > build      | one',
        'web     > build      | two',
        'api     > build      | three',
        'api     > build      | four'
      ])
    ).toEqual([
      `platform:quality > ${'bun run test:export-public'.padEnd(40)} | ok`,
      'platform:quality > bun run test:export-public | done',
      'web     > build      | one',
      'web > build | two',
      'api     > build      | three',
      'api > build | four'
    ])
  })

  it("leaves the widest command's padded output as printed until a line repeats its columns", () => {
    expect(
      normalized([
        `${widest} | File        | % Stmts`,
        `${widest} | src/a.ts    |   95.2`,
        `${padded('bun run lint')} | src/a.ts    |   95.2`
      ])
    ).toEqual([
      `${widest} | File        | % Stmts`,
      `${widest} | src/a.ts    |   95.2`,
      `${padded('bun run lint')} | src/a.ts    |   95.2`
    ])
  })

  it('leaves a table outside parallel output as printed when its rows differ', () => {
    const table = [
      'File            | % Stmts | % Branch',
      'src/foo.ts      |   95.2 |   100',
      'src/bar.ts      |   80.1 |    50'
    ]

    expect(normalized(table)).toEqual(table)
  })

  it('leaves indented lines and box-drawing separators as printed', () => {
    const lines = [
      '  expected   1 to be 2  | got',
      '  expected   1 to be 2  | got',
      '@kitman/web build: _nuxt/a.js      14.03 kB │ gzip:   2.85 kB',
      '@kitman/web build: _nuxt/a.js      14.03 kB │ gzip:   2.85 kB'
    ]

    expect(normalized(lines)).toEqual(lines)
  })

  it('keeps a line as printed when the aligned log could not pad it back exactly', () => {
    const lines = [`${padded('bun run a')} | one`, 'bun run a | printed unpadded']

    expect(normalized(lines)).toEqual(lines)
  })
})

describe('alignCheckLogColumns', () => {
  it('pads collapsed prefixes again exactly as `bun run --parallel` printed them, shell pipes included', () => {
    const printed = [
      `${padded('bun run test:vitest')} | one`,
      `${widest} | two      | cell`,
      'plain line',
      `${padded('bun run test:vitest')} | three`,
      `${widest} | two      | cell`,
      `${padded('bun run a | tee out.log')} | piped`,
      `${padded('bun run a | tee out.log')} | piped again`,
      `${padded('bun run a')} | not piped`,
      `${padded('bun run a')} | not piped again`,
      `platform:quality > ${padded('bun run test:vitest')} | four`,
      `platform:quality > ${padded('bun run test:vitest')} | five`
    ]

    const stored = normalized(printed)

    expect(stored.join('\n').length).toBeLessThan(printed.join('\n').length)
    expect(alignCheckLogColumns(stored.join('\n')).split('\n')).toEqual(printed)
  })

  it('pads a part read from the middle of a log by the widths its start shows', () => {
    const stored = normalized([
      `${padded('bun run a')} | first`,
      `${widest} | second`,
      `${padded('bun run a')} | boom on line 420`
    ])

    expect(alignCheckLogColumns(stored.slice(2).join('\n'), { before: stored.slice(0, 2).join('\n') })).toBe(
      `${padded('bun run a')} | boom on line 420`
    )
  })

  it('rebuilds every line the normalizer collapsed, whatever the output holds', () => {
    const tokens = ['a', 'b c', ' ', '  ', '|', '>', ' | ', '  | ', '   > ', 'x']
    let seed = 7

    const random = (below: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648

      return seed % below
    }

    const commands = ['bun run a', 'bun run a | tee b', 'bun run lint', 'job > bun run a']
    const width = Math.max(...commands.map(command => command.length))
    const unrebuilt: { readonly printed: string | undefined; readonly stored: string }[] = []
    let collapsed = 0

    for (let round = 0; round < 200; round += 1) {
      const printed = Array.from({ length: 40 }, () => {
        const content = Array.from({ length: random(8) }, () => tokens[random(tokens.length)]).join('')

        return random(3) === 0 ? content : `${(commands[random(commands.length)] ?? '').padEnd(width)} | ${content}`
      })

      const stored = normalized(printed)
      const aligned = alignCheckLogColumns(stored.join('\n')).split('\n')

      for (const [index, line] of stored.entries()) {
        if (line === printed[index]) continue
        collapsed += 1

        if (aligned[index] !== printed[index]) unrebuilt.push({ printed: printed[index], stored: line })
      }
    }

    expect(collapsed).toBeGreaterThan(0)
    expect(unrebuilt).toEqual([])
  })
})
