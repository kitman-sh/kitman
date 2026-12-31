import { describe, expect, it, test } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import { examplesOf, helpEntries, optionsOf, Usage } from './command-help'
import { runEffect } from './commands'
import { missionNoun } from './mission-noun'
import { cliTest, loggedLines } from './test-support'

/** The commands `kitman --help` names: those in its first line and those its usage lines start with. */
const topLevelCommands = () => {
  const [first = '', ...rest] = Usage.split('\n')
  const named = /<([^>]+)>/.exec(first)?.[1]?.split('|') ?? []
  const shown = rest.flatMap(line => /(?:^ {2}|\| )kitman ([a-z-]+)/.exec(line)?.[1] ?? [])

  return [...new Set([...named, ...shown])]
}

/** What `kitman ...args` printed, run on its own. */
const printed = (args: readonly string[]) =>
  cliTest(() =>
    Effect.gen(function* () {
      yield* runEffect(args)

      return (yield* loggedLines).join('\n')
    })
  )

describe('kitman <command> --help', () => {
  it.live('every command the top-level help names prints its usage, options and an example for --help and -h', () =>
    Effect.gen(function* () {
      const commands = topLevelCommands()
      const unhelpful: string[] = []

      expect(commands).toEqual(
        expect.arrayContaining(['run', 'task', 'inbox', 'decide', 'runner', 'transcript', 'lifecycle'])
      )

      for (const command of commands)
        for (const flag of ['--help', '-h']) {
          const help = yield* printed([command, flag])
          const usage = help.includes(`kitman ${command}`)
          const example = new RegExp(`Examples?:\\n {2}.*kitman ${command}\\b`).test(help)

          if (!usage || !help.includes('Options:') || !example) unhelpful.push(`kitman ${command} ${flag}`)
        }

      expect(unhelpful).toEqual([])
    })
  )

  it.live('every documented subcommand answers --help, also after its arguments', () =>
    Effect.gen(function* () {
      const unhelpful: string[] = []

      for (const entry of helpEntries)
        for (const path of entry.paths) {
          const words = path.split(' ')
          const usage = entry.lines[0] ?? ''

          if (!(yield* printed([...words, '--help'])).includes(usage)) unhelpful.push(`kitman ${path} --help`)

          if (!(yield* printed([...words, 'some-id', '--team', 'platform', '-h'])).includes(usage))
            unhelpful.push(`kitman ${path} some-id --team platform -h`)
        }

      expect(unhelpful).toEqual([])
    })
  )

  it.live('the runner and work-unit subcommands the top-level help leaves out answer --help with their own usage', () =>
    Effect.gen(function* () {
      const actions = {
        runner: [
          'attach',
          'attachments',
          'detach',
          'bootstrap',
          'install',
          'replica',
          'rescope',
          'grant',
          'register',
          'heartbeat'
        ],
        'work-unit': ['claim', 'start', 'heartbeat', 'complete', 'fail', 'cancel', 'get']
      }

      const unhelpful: string[] = []

      for (const [command, subcommands] of Object.entries(actions))
        for (const subcommand of subcommands) {
          const help = yield* printed([command, subcommand, 'some-id', '-h'])
          const usage = new RegExp(`^ {2}kitman ${command} (?:[a-z-]+\\|)*${subcommand}\\b`, 'm')

          if (!usage.test(help) || !new RegExp(`Examples?:\\n {2}kitman ${command} `).test(help))
            unhelpful.push(`kitman ${command} ${subcommand} some-id -h`)
        }

      expect(unhelpful).toEqual([])
    })
  )

  it.live('kitman run wait --help shows that command alone', () =>
    Effect.gen(function* () {
      const help = yield* printed(['run', 'wait', '--help'])

      expect(help).toContain('kitman run wait <run> [--until attention|finished]')
      expect(help).toContain('  --until attention|finished\n  --json\n  -h, --help')
      expect(help).toMatch(/Example:\n {2}kitman run wait \S+ --until finished/)
      expect(help).not.toContain('kitman run start')
    })
  )

  it.live('each group opens its --help with its own header, and only release with when Release runs', () =>
    Effect.gen(function* () {
      const releaseHeader = 'When Release runs:'
      const misheaded: string[] = []

      for (const command of ['pm', 'vision', missionNoun.command]) {
        const help = yield* printed([command, '--help'])

        if (help.includes(releaseHeader)) misheaded.push(`kitman ${command} --help`)
      }

      expect(misheaded).toEqual([])
      expect(yield* printed(['release', '--help'])).toMatch(new RegExp(`^${releaseHeader}`))
    })
  )

  it.live('a command Kitman does not know still fails with --help', () =>
    cliTest(() =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(runEffect(['bogus', '--help']))

        expect(Exit.isFailure(exit)).toBe(true)
      })
    )
  )

  test('every usage line has an example', () => {
    expect(helpEntries.filter(entry => examplesOf(entry).length === 0).map(entry => entry.lines[0])).toEqual([])
  })

  test('each example uses only options its usage lines show', () => {
    const unknown: string[] = []

    for (const example of new Set(helpEntries.flatMap(examplesOf))) {
      const entries = helpEntries.filter(entry => examplesOf(entry).includes(example))
      const command = entries[0]?.paths[0]?.split(' ')[0] ?? ''

      const options = new Set(
        optionsOf(
          command,
          entries.flatMap(entry => entry.lines)
        ).flatMap(option => option.split(/[ ,]+/))
      )

      for (const flag of example.match(/(?<=\s)--?[a-z][a-z-]*/g) ?? [])
        if (!options.has(flag)) unknown.push(`${flag} in ${example}`)
    }

    expect(unknown).toEqual([])
  })
})
