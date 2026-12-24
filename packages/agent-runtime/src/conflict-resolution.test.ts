import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'
import { conflictRegions, reformatsMergedLines } from './conflict-resolution'

/** Whether 'resolved' reformats a line git merged in 'merged', diffed as Kitman diffs a merged blob and a staged one. */
const reformats = (
  merged: readonly string[],
  resolved: readonly string[],
  otherSide?: readonly string[],
  path = 'src/file.ts'
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const repository = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-conflict-resolution-' })
    const git = (...args: string[]) => runCommand('git', ['-C', repository, ...args])
    const [was, is] = [merged.join('\n'), resolved.join('\n')]

    const blob = (name: string, content: string) =>
      Effect.andThen(fs.writeFileString(repository + '/' + name, content), git('hash-object', '-w', name)).pipe(
        Effect.map(out => out.trim())
      )

    yield* git('init', '--quiet')

    return reformatsMergedLines({
      path,
      merged: was,
      conflicts: conflictRegions(was, 7),
      resolved: is,
      diff: yield* git('diff', '--no-color', '-U0', yield* blob('merged', was), yield* blob('resolved', is)),
      ...(otherSide === undefined ? undefined : { otherSide: otherSide.join('\n') })
    })
  }).pipe(Effect.scoped, Effect.provide(BunServices.layer))

const conflict = [
  '<<<<<<< HEAD',
  "export const version = 'build'",
  '=======',
  "export const version = 'target'",
  '>>>>>>> 1234567'
]

const settled = "export const version = 'both'"

describe('conflictRegions', () => {
  it('spans each conflict from its opening marker to its closing one', () => {
    expect(conflictRegions(['top', ...conflict, 'bottom', ''].join('\n'), 7)).toEqual([{ start: 2, end: 6 }])
  })

  it('reads markers of the size the attributes give, and nested ones inside theirs', () => {
    const nested = [
      'top',
      '<<<<<<<<<< HEAD',
      '<<<<<<<<<<< x',
      'a',
      '>>>>>>>>>>> x',
      '>>>>>>>>>> y',
      'bottom',
      '<<<<<<< not a marker'
    ].join('\n')

    expect(conflictRegions(nested, 10)).toEqual([{ start: 2, end: 6 }])
  })

  it('reads a line inside a conflict that looks like its opening marker as its content', () => {
    const quoted = ['<<<<<<< HEAD', '<<<<<<< a fixture', '=======', 'b', '>>>>>>> x', 'clean', ...conflict].join('\n')

    expect(conflictRegions(quoted, 7)).toEqual([
      { start: 1, end: 5 },
      { start: 7, end: 11 }
    ])
  })

  it('finds a conflict at the end of a file without a trailing newline', () => {
    expect(conflictRegions(['done', '<<<<<<< HEAD', 'a', '=======', 'b', '>>>>>>> x'].join('\n'), 7)).toEqual([
      { start: 2, end: 6 }
    ])
  })
})

describe('reformatsMergedLines', () => {
  const file = [
    "import { greet } from './greet'",
    '',
    ...conflict,
    '',
    "export const settings = { retries: 3, backoff: 'exponential' }",
    ''
  ]

  it.effect('accepts a resolution that changes only the conflict', () =>
    Effect.gen(function* () {
      expect(yield* reformats(file, [...file.slice(0, 2), settled, ...file.slice(7)])).toBe(false)
    })
  )

  it.effect('accepts code a resolution changes outside the conflict, such as an import', () =>
    Effect.gen(function* () {
      const resolved = ["import { greet, wave } from './greet'", '', settled, '', file[9] ?? '', '']

      expect(yield* reformats(file, resolved)).toBe(false)
    })
  )

  it.effect('refuses a resolution that reformats a line outside the conflict', () =>
    Effect.gen(function* () {
      const resolved = [
        "import { greet } from './greet'",
        '',
        settled,
        '',
        'export const settings = {',
        '  retries: 3,',
        '  backoff: "exponential",',
        '};',
        ''
      ]

      expect(yield* reformats(file, resolved)).toBe(true)
    })
  )

  it.effect('refuses a reformat of a line right next to a conflict, in the same hunk as its resolution', () =>
    Effect.gen(function* () {
      const tight = ["const name = 'kitman'", ...conflict, '']

      expect(yield* reformats(tight, ['const name = "kitman";', settled, ''])).toBe(true)
      expect(yield* reformats(tight, ["const name = 'kitman'", settled, ''])).toBe(false)
    })
  )

  it.effect('refuses a reformat of a line right next to a change of code, in a file git merged cleanly', () =>
    Effect.gen(function* () {
      const clean = ["const name = 'kitman'", 'const retries = 3', '']

      expect(yield* reformats(clean, ['const name = "kitman";', 'const retries = 5', ''])).toBe(true)
      expect(yield* reformats(clean, ["const name = 'kitman'", 'const retries = 5', ''])).toBe(false)
    })
  )

  it.effect('refuses a trailing comma added before a closing bracket that did not change', () =>
    Effect.gen(function* () {
      const colors = ['enum Color {', '  Red,', '  Green', '}', '']

      expect(yield* reformats(colors, ['enum Color {', '  Red,', '  Green,', '}', ''])).toBe(true)
    })
  )

  it.effect('accepts the comma that comes before a new last member', () =>
    Effect.gen(function* () {
      const colors = ['enum Color {', '  Red,', '  Green', '}', '']

      expect(yield* reformats(colors, ['enum Color {', '  Red,', '  Green,', '  Blue', '}', ''])).toBe(false)
    })
  )

  it.effect('refuses semicolons, quotes and arrow parentheses alone', () =>
    Effect.gen(function* () {
      expect(yield* reformats(["export const f = x => 'a'", ''], ['export const f = (x) => "a";', ''])).toBe(true)
    })
  )

  it.effect('refuses lines joined into one', () =>
    Effect.gen(function* () {
      const wrapped = ['export const settings = {', '  retries: 3,', "  backoff: 'exponential'", '}', '']

      expect(yield* reformats(wrapped, ["export const settings = { retries: 3, backoff: 'exponential' }", ''])).toBe(
        true
      )
    })
  )

  it.effect('takes a change inside a string as a change of code, not of its layout', () =>
    Effect.gen(function* () {
      const caller = ["import { greet } from './first name'", 'greet()', '']

      expect(yield* reformats(caller, ["import { greet } from './firstname'", 'greet()', ''])).toBe(false)
      expect(yield* reformats(["const css = 'a;b'", ''], ["const css = 'ab'", ''])).toBe(false)
    })
  )

  it.effect('accepts lines taken as they are from the side git did not put in place', () =>
    Effect.gen(function* () {
      const branch = ["const name = 'kitman'", '', "export const version = '1.0.0'", '']
      const target = ['const name = "kitman"', '', "export const version = '2.0.0'", '']

      expect(yield* reformats(branch, target, target)).toBe(false)
      expect(yield* reformats(branch, target)).toBe(true)
      expect(
        yield* reformats(branch, ['const name = "kitman";', '', "export const version = '2.0.0'", ''], target)
      ).toBe(true)
    })
  )

  it.effect('accepts a conflict at the end of a file settled without a trailing newline', () =>
    Effect.gen(function* () {
      expect(yield* reformats(['done', ...conflict], ['done', settled])).toBe(false)
    })
  )

  it.effect('accepts lines that only move or close brackets in their own place', () =>
    Effect.gen(function* () {
      expect(
        yield* reformats(['function f() {', '  return 1', '}', ''], ['function f() {', '  return 2', '  }', ''])
      ).toBe(false)
    })
  )

  it.effect('accepts merged lines indented again because a needed edit nests them in a new block', () =>
    Effect.gen(function* () {
      const merged = [
        'export const attempt = Effect.gen(function* () {',
        '  const ready = yield* prepare()',
        '',
        '  const getNewest = Effect.suspend(() => {',
        '    const offered = newestOffered',
        '    return offered',
        '  })',
        '})',
        ''
      ]

      const resolved = [
        "export const attempt = (how: 'offered' | 'required') =>",
        '  Effect.gen(function* () {',
        '    const ready = yield* prepare()',
        '',
        '    const getNewest = Effect.suspend(() => {',
        '      const offered = newestOffered',
        '      return offered',
        '    })',
        '  })',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts a call wrapped again because a needed edit adds an argument to it', () =>
    Effect.gen(function* () {
      const merged = [
        'const found = () =>',
        "  hostEffect('tasks', {",
        '    tasks: tickets.map(ticket => {',
        '      return { key: ticket.key }',
        '    })',
        '  })',
        ''
      ]

      const resolved = [
        'const found = () =>',
        '  hostEffect(',
        "    'tasks',",
        '    {',
        '      tasks: tickets.map(ticket => {',
        '        return { key: ticket.key }',
        '      })',
        '    },',
        '    asked.planReviewed === undefined ? undefined : { planReviewed: asked.planReviewed }',
        '  )',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts arguments wrapped again because a needed rename lengthens their line', () =>
    Effect.gen(function* () {
      const merged = [
        'it(() => {',
        "  const { run, opened } = yield* building({ children: { 'review:1': waiving(unmet.criterion) } }, [",
        '    inSaml,',
        "    { criterion: 'Works', status: 'met', detail: 'a test' }",
        '  ])',
        '})',
        ''
      ]

      const resolved = [
        'it(() => {',
        '  const { run, opened } = yield* building(',
        "    { children: { 'rallied/review:1': waiving(unmet.criterion) } },",
        '    [',
        '      inSaml,',
        "      { criterion: 'Works', status: 'met', detail: 'a test' }",
        '    ]',
        '  )',
        '})',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('refuses an object a formatter expanded though nothing in or around it changed', () =>
    Effect.gen(function* () {
      const resolved = [
        "import { greet } from './greet'",
        '',
        settled,
        '',
        'export const settings = {',
        '  retries: 3,',
        "  backoff: 'exponential'",
        '}',
        ''
      ]

      expect(yield* reformats(file, resolved)).toBe(true)
    })
  )

  it.effect('refuses lines indented again inside a block that did not change', () =>
    Effect.gen(function* () {
      const block = ['describe(() => {', '  it(() => {', '    expect(1)', '  })', '})', '']
      const deeper = ['describe(() => {', '    it(() => {', '        expect(1)', '    })', '})', '']

      expect(yield* reformats(block, deeper)).toBe(true)
    })
  )

  it.effect('refuses a reformat beside a needed edit that sits in another block', () =>
    Effect.gen(function* () {
      const blocks = [
        'describe(() => {',
        "  it('a', () => {",
        '    expect(1)',
        '  })',
        "  it('b', () => {",
        "    expect('x')",
        '  })',
        '})',
        ''
      ]

      const resolved = [
        'describe(() => {',
        "  it('a', () => {",
        '    expect(2)',
        '  })',
        "  it('b', () => {",
        '    expect("x");',
        '  })',
        '})',
        ''
      ]

      expect(yield* reformats(blocks, resolved)).toBe(true)
    })
  )

  it.effect('accepts branches indented again because a needed edit nests them in a new condition', () =>
    Effect.gen(function* () {
      const merged = [
        'const serves =',
        "  ownership.kind === 'project'",
        '    ? ownership.projectId === run.projectId',
        "    : ownership.kind === 'personal'",
        ''
      ]

      const resolved = [
        'const serves =',
        '  projectId === null',
        "    ? ownership.kind === 'workspace'",
        "    : ownership.kind === 'project'",
        '      ? ownership.projectId === run.projectId',
        "      : ownership.kind === 'personal'",
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts a chain indented again because a needed edit removes the condition around it', () =>
    Effect.gen(function* () {
      const merged = [
        'const [changeRequest] =',
        '  run.projectId === null',
        '    ? []',
        '    : yield* tx',
        '        .select()',
        '        .limit(1)',
        ''
      ]

      const resolved = ['const [changeRequest] = yield* tx', '  .select()', '  .limit(1)', '']

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('refuses a line indented again before a needed edit, which cannot have moved it', () =>
    Effect.gen(function* () {
      const block = ['if (ready) {', '  start()', '  finish()', '}', '']

      expect(yield* reformats(block, ['if (ready) {', '    start()', '  finish(now)', '}', ''])).toBe(true)
    })
  )

  it.effect('accepts a Markdown table padded again where git merged its rows at different widths', () =>
    Effect.gen(function* () {
      const merged = ['| Step       | Does |', '| ---- | ---- |', '| plan/build | adds |', '', 'Plan first.', '']

      const resolved = [
        '| Step       | Does |',
        '| ---------- | ---- |',
        '| plan/build | adds |',
        '',
        'Plan it first.',
        ''
      ]

      expect(yield* reformats(merged, resolved, undefined, 'STEPS.md')).toBe(false)
    })
  )

  it.effect('accepts a Markdown table padded again because a needed edit widens a cell', () =>
    Effect.gen(function* () {
      const merged = ['# Steps', '', '| Step | Does |', '| ---- | ---- |', '| plan | adds |', '']
      const resolved = ['# Steps', '', '| Step       | Does |', '| ---------- | ---- |', '| plan/build | adds |', '']

      expect(yield* reformats(merged, resolved, undefined, 'STEPS.md')).toBe(false)
    })
  )

  it.effect('refuses a Markdown table padded again though none of its cells changed', () =>
    Effect.gen(function* () {
      const merged = ['| Step | Does |', '| ---- | ---- |', '| plan | adds |', '', 'Plan first.', '']
      const resolved = ['| Step   | Does   |', '| ------ | ------ |', '| plan   | adds   |', '', 'Plan it first.', '']

      expect(yield* reformats(merged, resolved, undefined, 'STEPS.md')).toBe(true)
    })
  )

  it.effect('refuses the quotes and semicolons of a block whose conflict was settled', () =>
    Effect.gen(function* () {
      const merged = [
        "it('settles', () => {",
        "    const seen = read('one')",
        '<<<<<<< HEAD',
        "    expect(version).toBe('build')",
        '=======',
        "    expect(version).toBe('target')",
        '>>>>>>> 1234567',
        '    expect(seen).toEqual({ a: 1 })',
        '})',
        ''
      ]

      const resolved = [
        'it("settles", () => {',
        '    const seen = read("one");',
        "    expect(version).toBe('both')",
        '    expect(seen).toEqual({',
        '      a: 1,',
        '    });',
        '});',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('refuses other blocks reformatted with the one that holds the conflict', () =>
    Effect.gen(function* () {
      const merged = [
        "describe('all', () => {",
        "  it('settles', () => {",
        '<<<<<<< HEAD',
        "    expect(version).toBe('build')",
        '=======',
        "    expect(version).toBe('target')",
        '>>>>>>> 1234567',
        '  })',
        '',
        "  it('stays', () => {",
        "    keep('this')",
        '  })',
        '})',
        ''
      ]

      const resolved = [
        'describe("all", () => {',
        '  it("settles", () => {',
        '    expect(version).toBe("both");',
        '  });',
        '',
        '  it("stays", () => {',
        '    keep("this");',
        '  });',
        '});',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('refuses an object expanded in a block whose edit is in another statement', () =>
    Effect.gen(function* () {
      const merged = ["it('settles', () => {", "  read('one')", '', '  expect(seen).toEqual({ a: 1 })', '})', '']

      const resolved = [
        "it('settles', () => {",
        "  read('two')",
        '',
        '  expect(seen).toEqual({',
        '    a: 1',
        '  })',
        '})',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('accepts paragraphs moved out because a needed edit removes the block around them', () =>
    Effect.gen(function* () {
      const merged = [
        'const run = (task) => {',
        '  if (task) {',
        '    one(task)',
        '',
        '    two(task)',
        '',
        '    three(task)',
        '  }',
        '}',
        ''
      ]

      const resolved = ['const run = (task) => {', '  one(task)', '', '  two(task)', '', '  three(task)', '}', '']

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts paragraphs moved out because a needed edit removes the try around them', () =>
    Effect.gen(function* () {
      const merged = [
        'const run = (task) => {',
        '  try {',
        '    one(task)',
        '',
        '    two(task)',
        '',
        '    three(task)',
        '  } catch (error) {',
        '    log(error)',
        '  }',
        '}',
        ''
      ]

      const resolved = ['const run = (task) => {', '  one(task)', '', '  two(task)', '', '  three(task)', '}', '']

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts a call joined because the block a needed edit removes leaves it room', () =>
    Effect.gen(function* () {
      const merged = [
        'const run = (task) => {',
        '  if (task) {',
        '    one(task)',
        '',
        '    two(',
        '      task,',
        '      task',
        '    )',
        '  }',
        '}',
        ''
      ]

      const resolved = ['const run = (task) => {', '  one(task)', '', '  two(task, task)', '}', '']

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts paragraphs moved in around a template literal that stays as it was', () =>
    Effect.gen(function* () {
      const merged = [
        'const run = task => {',
        '  one(task)',
        '',
        '  query(`',
        'select 1',
        '`)',
        '',
        '  three(task)',
        '}',
        ''
      ]

      const resolved = [
        'const run = task => {',
        '  try {',
        '    one(task)',
        '',
        '    query(`',
        'select 1',
        '`)',
        '',
        '    three(task)',
        '  } catch {',
        '    log(task)',
        '  }',
        '}',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('accepts Vue markup moved in because a needed edit wraps it', () =>
    Effect.gen(function* () {
      const merged = [
        '<template>',
        '  <section>',
        '    <p>One</p>',
        '',
        '    <p>Two</p>',
        '  </section>',
        '</template>',
        ''
      ]

      const resolved = [
        '<template>',
        '  <section>',
        '    <div>',
        '      <p>One</p>',
        '',
        '      <p>Two</p>',
        '    </div>',
        '  </section>',
        '</template>',
        ''
      ]

      expect(yield* reformats(merged, resolved, undefined, 'src/Page.vue')).toBe(false)
    })
  )

  it.effect('accepts YAML moved in because a needed edit nests it under a new key', () =>
    Effect.gen(function* () {
      const merged = ['build:', '  script: a', '', 'test:', '  script: b', '']

      const resolved = ['jobs:', '  build:', '    script: a', '', '  test:', '    script: b', '']

      expect(yield* reformats(merged, resolved, undefined, 'ci.yml')).toBe(false)
    })
  )

  it.effect('accepts a call chain broken because a needed edit adds a call to it', () =>
    Effect.gen(function* () {
      const merged = [
        'const pause = () =>',
        '  db.transaction(tx =>',
        '    Effect.gen(function* () {',
        '      return yield* pauseIn(tx)',
        '    })',
        '  )',
        ''
      ]

      const resolved = [
        'const pause = () =>',
        '  db',
        '    .transaction(tx =>',
        '      Effect.gen(function* () {',
        '        return yield* pauseIn(tx)',
        '      })',
        '    )',
        '    .pipe(noticed)',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('takes whitespace in a multi-line template literal as data', () =>
    Effect.gen(function* () {
      const merged = ['const query = sql`', '  SELECT a', '  FROM b', '`', '']

      const resolved = ['const query = sql`', 'SELECT a', 'FROM b', '`', '']

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('reads code after a template literal that nests another', () =>
    Effect.gen(function* () {
      const merged = ["const label = `a ${on ? `b ${c}` : ''}`", "const name = 'kitman'", '']

      const resolved = ["const label = `a ${on ? `b ${c}` : ''}`", 'const name = "kitman"', '']

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('refuses a comment spaced again', () =>
    Effect.gen(function* () {
      const merged = ['//  a note', 'const retries = 3', '']

      const resolved = ['// a note', 'const retries = 3', '']

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('refuses blank lines collapsed outside the conflict', () =>
    Effect.gen(function* () {
      const merged = ['const a = 1', '', '', 'const b = 2', 'const c = 3', '']

      const resolved = ['const a = 1', '', 'const b = 2', 'const c = 4', '']

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('takes blank lines in a template literal as data', () =>
    Effect.gen(function* () {
      const merged = ['const text = `one', '', '', 'two`', '']

      const resolved = ['const text = `one', '', 'two`', '']

      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  const separatorsMoved: readonly (readonly [string, readonly string[], readonly string[]])[] = [
    [
      'a member added after the last one of a union',
      ['type State =', "  | 'open'", "  | 'closed';", 'const kept = 1;', ''],
      ['type State =', "  | 'open'", "  | 'closed'", "  | 'merged';", 'const kept = 1;', '']
    ],
    [
      'the last member of a union removed',
      ['type State =', "  | 'open'", "  | 'closed'", "  | 'merged';", 'const kept = 1;', ''],
      ['type State =', "  | 'open'", "  | 'closed';", 'const kept = 1;', '']
    ],
    [
      'the last statement of a function made the last element of an array',
      ['const run = async () => {', '  await doA();', '  doB();', '};', ''],
      ['const run = async () => {', '  await Promise.all([', '    doA(),', '    doB(),', '  ]);', '};', '']
    ],
    [
      'a call chained after the last one',
      ['await tx', '  .insert(tasks)', '  .values(v);', 'done();', ''],
      ['await tx', '  .insert(tasks)', '  .values(v)', '  .returning();', 'done();', '']
    ]
  ]

  it.effect.each(separatorsMoved)('accepts a separator moved by %s', ([, merged, resolved]) =>
    Effect.gen(function* () {
      expect(yield* reformats(merged, resolved)).toBe(false)
    })
  )

  it.effect('refuses semicolons dropped from the lines beside such an edit', () =>
    Effect.gen(function* () {
      const merged = ['type State =', "  | 'open'", "  | 'closed';", 'const kept = 1;', 'const more = 2;', '']

      const resolved = [
        'type State =',
        "  | 'open'",
        "  | 'closed'",
        "  | 'merged'",
        'const kept = 1',
        'const more = 2',
        ''
      ]

      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  const oneCall = ['go({ a: 1, b: 2 })']
  const expandedCall = ['go({', '  a: 1,', '  b: 2', '})']
  const withSemicolon = (lines: readonly string[]) => [...lines.slice(0, -1), lines.at(-1) + ';']

  const relaidAbove: readonly (readonly [string, readonly string[], readonly string[], string?])[] = [
    ['an object', ['const settings = { a: 1, b: 2 }', ''], ['const settings = {', '  a: 1,', '  b: 2', '}', '']],
    ['a type literal', ['type Settings = { a: 1; b: 2 }'], ['type Settings = {', '  a: 1', '  b: 2', '}']],
    ['an array', ['const all = [1, 2]', ''], ['const all = [', '  1,', '  2', ']', '']],
    ['a call', oneCall, expandedCall],
    ['a joined call', [...expandedCall, ''], [...oneCall, '']],
    ['calls in a row', [...oneCall, ...oneCall, ...oneCall], [...expandedCall, ...expandedCall, ...expandedCall]],
    [
      'calls in a row that end in semicolons',
      [...withSemicolon(oneCall), ...withSemicolon(oneCall)],
      [...withSemicolon(expandedCall), ...withSemicolon(expandedCall)]
    ],
    ['a CSS rule', ['.a { color: red }', ''], ['.a {', '  color: red', '}', ''], 'a.css']
  ]

  it.effect.each(relaidAbove)('refuses %s laid out again above a conflict', ([, was, is, path]) =>
    Effect.gen(function* () {
      expect(yield* reformats([...was, ...conflict, ''], [...is, settled, ''], undefined, path)).toBe(true)
      expect(yield* reformats([...was, ...conflict, ''], [...was, settled, ''], undefined, path)).toBe(false)
    })
  )

  it.effect('refuses an object laid out again above the second of two conflicts', () =>
    Effect.gen(function* () {
      const merged = [...conflict, 'const settings = { a: 1 }', ...conflict, '']

      expect(yield* reformats(merged, [settled, 'const settings = {', '  a: 1', '}', settled, ''])).toBe(true)
    })
  )

  it.effect('refuses the first statement of a block laid out again beside an edit to the call around it', () =>
    Effect.gen(function* () {
      const merged = ["it('settles', () => {", '  go({ a: 1 })', '})', '']
      const header = "it('has settled', () => {"

      expect(yield* reformats(merged, [header, '  go({', '    a: 1', '  })', '})', ''])).toBe(true)
      expect(yield* reformats(merged, [header, '  go({ a: 1 })', '})', ''])).toBe(false)
    })
  )

  const conflicting = (branch: string, target: string) => ['<<<<<<< HEAD', branch, '=======', target, '>>>>>>> 1234567']

  const bodyConflict = conflicting("  read('build')", "  read('target')")

  const headers: readonly (readonly [string, (name: string) => string, string])[] = [
    ['a function', name => `function ${name}(input) {`, '}'],
    ['a function that returns an object', name => `function ${name}(): { a: string } {`, '}'],
    ['an arrow function', name => `const ${name} = input => {`, '}'],
    ['a describe', name => `describe('${name}', () => {`, '})'],
    ['a condition', name => `if (${name}) {`, '}'],
    ['a class', name => `class ${name} {`, '}'],
    ['a generic class', name => `class ${name} extends Base<Input> {`, '}'],
    ['an object', name => `const ${name} = {`, '}']
  ]

  it.effect.each(headers)('refuses the body of %s laid out again under its settled header', ([, header, close]) =>
    Effect.gen(function* () {
      const isObject = header('one').endsWith('= {')

      const members = (call: readonly string[]) =>
        [...(isObject ? ['first: 1,'] : ['first()']), '', ...(isObject ? ['last: ' + call[0], ...call.slice(1)] : call)]
          .map(line => (line === '' ? '' : '  ' + line))
          .concat(close, '')

      const merged = [...conflicting(header('one'), header('two')), ...members(oneCall)]

      expect(yield* reformats(merged, [header('both'), ...members(expandedCall)])).toBe(true)
      expect(yield* reformats(merged, [header('both'), ...members(oneCall)])).toBe(false)
    })
  )

  const besideBodyConflict: readonly (readonly [string, readonly string[], readonly string[]])[] = [
    [
      'the parameters above it and a later statement',
      ['function run(first, second) {', ...bodyConflict, '', '  go({ a: 1 })', '}', ''],
      ['function run(', '  first,', '  second', ') {', "  read('both')", '', '  go({', '    a: 1', '  })', '}', '']
    ],
    [
      'the parameters above it',
      ['function run(first, second) {', ...bodyConflict, '', '  go({ a: 1 })', '}', ''],
      ['function run(', '  first,', '  second', ') {', "  read('both')", '', '  go({ a: 1 })', '}', '']
    ],
    [
      'a later statement under a renamed parameter',
      ['function run(first) {', ...bodyConflict, '', '  go({ a: 1 })', '}', ''],
      ['function run(second) {', "  read('both')", '', '  go({', '    a: 1', '  })', '}', '']
    ],
    [
      'a statement between it and a renamed parameter',
      ['function run(first) {', '  go({ a: 1 })', ...bodyConflict, '}', ''],
      ['function run(second) {', '  go({', '    a: 1', '  })', "  read('both')", '}', '']
    ],
    [
      'the call chained to its block',
      ['make(() => {', ...bodyConflict, '}).pipe(first, second)', ''],
      ['make(() => {', "  read('both')", '}).pipe(', '  first,', '  second', ')', '']
    ],
    [
      'the next condition',
      ['if (first) {', ...bodyConflict, '} else if (second && third) {', '  go()', '}', ''],
      ['if (first) {', "  read('both')", '} else if (', '  second &&', '  third', ') {', '  go()', '}', '']
    ],
    [
      'the next condition after an edited one',
      ['if (first) {', ...bodyConflict, '} else if (second && third) {', '  go()', '}', ''],
      ['if (fourth) {', "  read('both')", '} else if (', '  second &&', '  third', ') {', '  go()', '}', '']
    ],
    [
      'a statement of the same else branch',
      ['if (first) {', '  go()', '} else {', ...bodyConflict, '  go({ a: 1 })', '}', ''],
      ['if (first) {', '  go()', '} else {', "  read('both')", '  go({', '    a: 1', '  })', '}', '']
    ]
  ]

  it.effect.each(besideBodyConflict)('refuses %s laid out again with a conflict in a body', ([, merged, resolved]) =>
    Effect.gen(function* () {
      expect(yield* reformats(merged, resolved)).toBe(true)
    })
  )

  it.effect('accepts a call joined because an edit empties the block in it', () =>
    Effect.gen(function* () {
      const merged = ['make(', '  first,', '  () => {', '    go()', '  }', ')', '']

      expect(yield* reformats(merged, ['make(first, () => {})', ''])).toBe(false)
    })
  )

  const startsLikeAnOperator: readonly (readonly [string, string, readonly string[], readonly string[]])[] = [
    ['a comment', 'src/file.ts', ['run()'], ['// Then run.', 'run()']],
    ['an element', 'src/Page.tsx', ['run()'], ['<p>One</p>', 'run()']],
    ['a CSS rule', 'a.css', ['p { margin: 0 }'], ['.b { margin: 0 }', 'p { margin: 0 }']],
    ['a list item', 'ci.yml', ['last: 1'], ['- one', 'last: 1']]
  ]

  it.effect.each(startsLikeAnOperator)('refuses a relaid line above %s an edit adds', ([, path, was, is]) =>
    Effect.gen(function* () {
      const [joined, expanded] = path.endsWith('.css')
        ? [['.a { color: red }'], ['.a {', '  color: red', '}']]
        : path.endsWith('.yml')
          ? [['- [a, b]'], ['- [', '    a, b', '  ]']]
          : [oneCall, expandedCall]

      expect(yield* reformats([...joined, ...was, ''], [...expanded, ...is, ''], undefined, path)).toBe(true)
    })
  )

  it.effect('refuses the statement before a chain an edit adds a call to, but accepts the chain laid out again', () =>
    Effect.gen(function* () {
      const chain = ['db.select({ a: 1 }).from(tasks)']
      const longer = ['db', '  .select({ a: 1 })', '  .from(tasks)', '  .limit(1)']

      expect(yield* reformats([...oneCall, ...chain, ''], [...oneCall, ...longer, ''])).toBe(false)
      expect(yield* reformats([...oneCall, ...chain, ''], [...expandedCall, ...longer, ''])).toBe(true)
    })
  )

  it.effect('accepts a chain laid out again because the conflict settled after it carries it on', () =>
    Effect.gen(function* () {
      const merged = [
        'db.select({ a: 1 })',
        '<<<<<<< HEAD',
        '  .limit(1)',
        '=======',
        '  .limit(2)',
        '>>>>>>> 1234567',
        ''
      ]

      expect(yield* reformats(merged, ['db', '  .select({', '    a: 1', '  })', '  .limit(3)', ''])).toBe(false)
      expect(yield* reformats(merged, ['db.select({', '  a: 1', '})', ''])).toBe(false)
    })
  )

  const indentedAgain: readonly (readonly [string, string, readonly string[], readonly string[]])[] = [
    [
      'a function body from two spaces to four',
      'src/file.ts',
      ['function run() {', ...conflict, '  two()', '', '  three()', '}', ''],
      ['function run() {', '  one()', '    two()', '', '    three()', '}', '']
    ],
    [
      'a function body with its settled conflict',
      'src/file.ts',
      ['function run() {', ...conflict, '  two()', '', '  three()', '}', ''],
      ['function run() {', '    one()', '    two()', '', '    three()', '}', '']
    ],
    [
      'a function body to tabs',
      'src/file.ts',
      ['function run() {', ...conflict, '  two()', '', '  three()', '}', ''],
      ['function run() {', '  one()', '\ttwo()', '', '\tthree()', '}', '']
    ],
    [
      'a function body after an edited statement',
      'src/file.ts',
      ['function run() {', '  one()', '  two()', '', '  three()', '}', ''],
      ['function run() {', '  first()', '    two()', '', '    three()', '}', '']
    ],
    [
      'a function body under an edited signature',
      'src/file.ts',
      ['function run() {', '  one()', '', '  two()', '}', ''],
      ['function run(now) {', '    one()', '', '    two()', '}', '']
    ],
    [
      'a YAML mapping',
      'ci.yml',
      ['build:', '<<<<<<< HEAD', '  a: 1', '=======', '  a: 2', '>>>>>>> 1234567', '  b: 1', '', '  c: 1', ''],
      ['build:', '    a: 3', '    b: 1', '', '    c: 1', '']
    ],
    [
      'a Python body',
      'run.py',
      ['def run():', '<<<<<<< HEAD', '    a()', '=======', '    b()', '>>>>>>> 1234567', '    c()', '', '    d()', ''],
      ['def run():', '  e()', '  c()', '', '  d()', '']
    ]
  ]

  it.effect.each(indentedAgain)('refuses %s indented again though nothing wraps it', ([, path, merged, resolved]) =>
    Effect.gen(function* () {
      expect(yield* reformats(merged, resolved, undefined, path)).toBe(true)
    })
  )

  const wrapped: readonly (readonly [string, string, readonly string[], readonly string[]])[] = [
    [
      'a condition a settled conflict adds',
      'src/file.ts',
      ['function run() {', ...conflict, '  two()', '', '  three()', '}', ''],
      ['function run() {', '  if (ready) {', '    two()', '', '    three()', '  }', '}', '']
    ],
    [
      'a condition a settled conflict drops',
      'src/file.ts',
      [
        'function run() {',
        '<<<<<<< HEAD',
        '  if (ready) {',
        '=======',
        '  one()',
        '>>>>>>> 1234567',
        '    two()',
        '',
        '    three()',
        '<<<<<<< HEAD',
        '  }',
        '=======',
        '>>>>>>> 1234567',
        '}',
        ''
      ],
      ['function run() {', '  one()', '  two()', '', '  three()', '}', '']
    ],
    [
      'a condition whose header takes several lines',
      'src/file.ts',
      ['function run() {', '  two()', '', '  three()', '}', ''],
      ['function run() {', '  if (', '    a &&', '    b', '  ) {', '    two()', '', '    three()', '  }', '}', '']
    ],
    [
      'an element that takes over its attributes',
      'src/Page.vue',
      ['<template>', '  <Card', '    v-for="a in all"', '    :key="a"', '    title="One"', '  />', '</template>', ''],
      [
        '<template>',
        '  <div',
        '    v-for="a in all"',
        '    :key="a"',
        '  >',
        '    <Card',
        '      title="One"',
        '    />',
        '  </div>',
        '</template>',
        ''
      ]
    ],
    [
      'a JSON key',
      'a.json',
      ['{', '  "a": 1,', '', '  "b": 2', '}', ''],
      ['{', '  "all": {', '    "a": 1,', '', '    "b": 2', '  }', '}', '']
    ],
    [
      'a Python condition',
      'run.py',
      ['def run():', '    a()', '', '    b()', ''],
      ['def run():', '    if ready:  # now', '        a()', '', '        b()', '']
    ],
    [
      'a Ruby block',
      'run.rb',
      ['def run', '  a', '', '  b', 'end', ''],
      ['def run', '  if ready', '    a', '', '    b', '  end', 'end', '']
    ],
    ['a Markdown list item', 'a.md', ['One.', '', 'Two.', ''], ['- All:', '', '  One.', '', '  Two.', '']],
    [
      'a Markdown list item with a wider number',
      'a.md',
      ['9. All', '', '   One.', '', '   Two.', ''],
      ['10. All', '', '    One.', '', '    Two.', '']
    ]
  ]

  it.effect.each(wrapped)('accepts lines moved by %s', ([, path, merged, resolved]) =>
    Effect.gen(function* () {
      expect(yield* reformats(merged, resolved, undefined, path)).toBe(false)
    })
  )

  it.effect('refuses the list markers of a Markdown file rewritten', () =>
    Effect.gen(function* () {
      const merged = ['# Steps', '', '* Plan', '* Build', '']

      const resolved = ['# Steps', '', '- Plan', '- Build', '']

      expect(yield* reformats(merged, resolved, undefined, 'STEPS.md')).toBe(true)
    })
  )

  it('compares a long file of lines that start alike in bounded time', () => {
    const count = 20_000
    const lines = (from: number) => Array.from({ length: count }, (_, at) => `"k": ${from + at},`).join('\n')
    const started = performance.now()

    expect(
      reformatsMergedLines({
        path: 'data.json',
        merged: lines(0),
        conflicts: [],
        resolved: lines(1),
        diff: `@@ -1,${count} +1,${count} @@`
      })
    ).toBe(false)
    expect(performance.now() - started).toBeLessThan(5_000)
  })

  it('finds nothing in a binary diff', () => {
    expect(
      reformatsMergedLines({
        path: 'logo.png',
        merged: '',
        conflicts: [],
        resolved: '',
        diff: 'Binary files a/x and b/x differ'
      })
    ).toBe(false)
  })
})
