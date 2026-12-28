import { describe, expect, it } from '@effect/vitest'
import { scriptUse } from './claude-script'

const ask = 'tools.mcp__kitman__ask({ prompt: "Run $`rm` (now)?", options: ["Yes", "No"] })'

describe('scriptUse', () => {
  it.each([
    ['sleeps', "await sleep(560000); 'waited'"],
    ['sleeps in the shell', 'await $`sleep 540`'],
    ['awaits an ask', `const answer = await ${ask}; answer`],
    ['awaits an ask by its quoted name', "await tools['mcp__kitman__ask']({ prompt: 'Which?' })"],
    ['awaits an ask by its bare name', 'await mcp__kitman__ask({ prompt: "Which?" })'],
    ['awaits a submit_output', 'await tools.mcp__kitman__submit_output({ output: {} })'],
    ['keeps an ask for later', `globalThis.asked = ${ask}.then(a => { globalThis.answer = a; return a }); 'asked'`],
    ['awaits an ask it kept', 'const answer = await globalThis.asked; answer'],
    ['races an ask with a sleep', "await Promise.race([globalThis.asked, sleep(580000).then(() => 'pending')])"],
    [
      'looks at a variable between sleeps',
      "for (let i = 0; i < 55 && !self.answer; i++) await sleep(10000);\nself.answer ? JSON.stringify(self.answer) : 'pending'"
    ],
    ['names work only in text', "// await $`bun test`\nawait sleep(1000) /* edit(a) */; `ran edit() ${'it'}'s`"]
  ])('waits when it %s', (_does, script) => {
    expect(scriptUse(script)).toBe('waits')
  })

  it.each([
    ['its Run', 'await sleep(60000); await $`kitman run show 01a2 --json 2>&1`.nothrow().text()'],
    [
      'a log',
      "for (;;) { const t = await $`tail -c 300 ${log}`.text(); if (t.includes('EXIT')) break; await sleep(30000) }"
    ],
    ['a file', "await sleep(1000); (await file('/tmp/out').text()).slice(-400)"]
  ])('polls when it looks at %s between sleeps', (_does, script) => {
    expect(scriptUse(script)).toBe('polls')
  })

  it.each([
    ['runs a command', 'await $`bun test`'],
    ['runs a command as a string', "await $('bun test')"],
    ['runs a command after a sleep', 'await sleep(1000); await $`bun test`'],
    ['runs a command inside a template', '`${await $`bun test`.text()}`'],
    ['reads without sleeping', 'await $`cat a.ts`.text()'],
    ['works beside its ask', `const asked = ${ask}; await $('bun test'); await asked`],
    ['edits a file', "await edit('a.ts', 'a', 'b'); await sleep(1000)"],
    ['calls another tool', "await tools.Agent({ prompt: 'Look' })"],
    ['calls a tool by a computed name', "await tools[name]({ command: 'bun test' })"],
    ['renames a tool', "const { Bash: run } = tools; await run({ command: 'bun test' })"],
    ['hands the shell to a loop', 'await Promise.all(commands.map($))'],
    ['calls a helper it kept', 'await globalThis.waitForBuild(540000)'],
    ['holds a regular expression', "/'/.test(a); await $`bun test` //'"],
    ['never ends a string', "await sleep(1000); 'waited"],
    ['is too long to read', `await sleep(1000) //${'x'.repeat(20_000)}`]
  ])('works when it %s', (_does, script) => {
    expect(scriptUse(script)).toBe('works')
  })
})
