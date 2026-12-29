import { describe, expect, it } from '@effect/vitest'
import { scriptUse, toolUse } from './claude-script'

const ask = 'tools.mcp__kitman__ask({ prompt: "Run $`rm` (now)?", options: ["Yes", "No"] })'

describe('scriptUse', () => {
  it.each([
    ['sleeps', "await sleep(560000); 'waited'"],
    ['sleeps in the shell', 'await $`sleep 540`'],
    ['sleeps in the shell with a time limit', "await $('sleep 560', 600000)"],
    ['sleeps with the Bash tool', "await tools.Bash({ description: 'Wait', command: 'sleep 560', timeout: 600000 })"],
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
    ['a file', "await sleep(1000); (await file('/tmp/out').text()).slice(-400)"],
    ['a file with a tool', "await sleep(560000); await tools.Read({ file_path: 'a' })"],
    ['a log in one command', 'await $`sleep 560; tail -5 build.log`'],
    ['its Run in one command', 'await $`sleep 560 && kitman run show ${id}`'],
    [
      'a log for a pattern',
      "for (;;) { if (/Tests |it's/.test(await $`cat ${log}`.text())) break; await sleep(10000) }"
    ],
    ['Kitman', "await sleep(1000); await tools.mcp__kitman__execute({ code: 'return await kitman.runs.get({ run })' })"]
  ])('polls when it looks at %s between sleeps', (_does, script) => {
    expect(scriptUse(script)).toBe('polls')
  })

  it.each([
    ['runs a command', 'await $`bun test`'],
    ['runs a command as a string', "await $('bun test')"],
    ['runs a command after a sleep', 'await sleep(1000); await $`bun test`'],
    ['runs a command inside a template', '`${await $`bun test`.text()}`'],
    ['chains a command to a look', 'await sleep(1000); await $`ls && bun test`'],
    ['chains a command to a look in a string', "await sleep(1000); await $('cat x\\nbun run build')"],
    ['joins a command to a sleep', "await $('sleep 1; ' + command)"],
    ['runs an expression after a look', 'await sleep(1000); await $`cat a; ${command}`'],
    ['runs a command inside a look', 'await sleep(1000); await $`cat ${await $`bun test`.text()}`'],
    [
      'changes something in Kitman',
      "await tools.mcp__kitman__execute({ code: 'await kitman.tasks.create({ title })' })"
    ],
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

  it('looks when it reads without sleeping', () => {
    expect(scriptUse('await $`cat a.ts`.text()')).toBe('looks')
  })
})

describe('toolUse', () => {
  it.each([
    ['Bash', { command: 'sleep 560' }, 'waits'],
    ['Bash', { command: 'sleep 540; kitman run show 01a2' }, 'polls'],
    ['Bash', { command: 'bun test' }, 'works'],
    ['REPL', { code: 'await sleep(560000)' }, 'waits'],
    ['mcp__kitman__ask', { prompt: 'Which?' }, 'waits'],
    ['mcp__kitman__check_output', {}, 'looks'],
    ['mcp__kitman__execute', { code: 'return await kitman.runs.get({ run })' }, 'looks'],
    ['mcp__kitman__execute', { code: 'await kitman.runs.stop({ run })' }, 'works'],
    ['Read', { file_path: 'a.ts' }, 'looks'],
    ['Edit', { file_path: 'a.ts' }, 'works'],
    ['mcp__other__ask', {}, 'works']
  ])('of %s with %o is %s', (name, input, use) => {
    expect(toolUse(name, input)).toBe(use)
  })
})
