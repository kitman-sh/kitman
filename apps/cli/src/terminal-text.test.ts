import { expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { printJson, table } from './output'
import { printableText, terminalConsole } from './terminal-text'

const clipboard = '\u001B]52;c;SEFDS0VE\u0007'

it('spells out what would drive the terminal, and lets lines, tabs and colours pass', () => {
  expect(printableText(`a${clipboard}b`)).toBe('a\\u001b]52;c;SEFDS0VE\\u0007b')
  expect(printableText('\u001B[2J\u001B[1;1H\u009B2J\rOK\b\u007F')).toBe(
    '\\u001b[2J\\u001b[1;1H\\u009b2J\\u000dOK\\u0008\\u007f'
  )
  expect(printableText('one\r\ntwo\n\tthree \u001B[1;31mred\u001B[0m é 🐕')).toBe(
    'one\r\ntwo\n\tthree \u001B[1;31mred\u001B[0m é 🐕'
  )
})

it.effect('holds every line the CLI prints to it, and keeps JSON what it was', () =>
  Effect.gen(function* () {
    const printed: string[] = []

    const base: Console.Console = Object.assign(Object.create(console), {
      log: (text: string) => void printed.push(text),
      error: (text: string) => void printed.push(text)
    })

    const value = { title: `a${clipboard}\u009B2Jb` }

    yield* Effect.gen(function* () {
      yield* Console.log(value.title)
      yield* Console.error(value.title)
      yield* printJson(value)
    }).pipe(Effect.provideService(Console.Console, terminalConsole(base)))

    for (const control of ['\u0007', '\u001B', '\u009B']) expect(printed.join('')).not.toContain(control)
    expect(decodeJsonStringSync(printed[2] ?? '')).toEqual(value)
  })
)

it('keeps a table one line to a row, with nothing in a cell but text', () => {
  const rows = table([
    { id: '1', title: `a${clipboard}\nb\u001B[8mc` },
    { id: '2', title: 'plain' }
  ]).split('\n')

  expect(rows).toHaveLength(3)
  expect(rows[1]).toContain('a\\u001b]52;c;SEFDS0VE\\u0007\\u000ab\\u001b[8mc')
})
