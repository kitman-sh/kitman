import * as Result from 'effect/Result'
import { parseCommand } from './commands'
import { unitLines } from './init'

/** What a service's command starts: a Runner, and the control plane it names, if any. */
export type RunnerStart = {
  /** The first word of the service's command, as its definition gives it. */
  readonly program: string
  readonly runnerId: string
  readonly apiUrl?: string
  /** It may name its control plane in a way not read here, such as in its environment. */
  readonly apiUrlUnread: boolean
}

/** `kitman`, a release binary such as `kitman-runner-1.2.3-linux-amd64`, or a source checkout's entry point. */
const kitmanProgram = /(?:^|\/)(?:kitman(?:-runner-v?\d[^/]*)?|cli\/src\/index\.ts)$/u

const shells = new Set(['sh', 'bash', 'dash', 'ksh', 'zsh', 'fish'])

type Launcher = {
  /** The options that take the next word. */
  readonly valueOptions?: readonly string[]
  /** How many words stand between its options and the command. */
  readonly operands?: number
  /** It takes `NAME=value` words before the command. */
  readonly assignments?: boolean
}

/** The programs that run the command given after their options. */
const launchers = new Map<string, Launcher>([
  ['caffeinate', { valueOptions: ['-t', '-w'] }],
  [
    'chrt',
    {
      valueOptions: ['-T', '--sched-runtime', '-P', '--sched-period', '-D', '--sched-deadline'],
      operands: 1
    }
  ],
  ['command', {}],
  ['dbus-run-session', { valueOptions: ['--config-file', '--dbus-daemon'] }],
  ['env', { valueOptions: ['-u', '--unset', '-C', '--chdir'], assignments: true }],
  ['exec', { valueOptions: ['-a'] }],
  ['ionice', { valueOptions: ['-c', '--class', '-n', '--classdata'] }],
  ['nice', { valueOptions: ['-n', '--adjustment'] }],
  ['nohup', {}],
  ['setsid', {}],
  ['stdbuf', { valueOptions: ['-i', '--input', '-o', '--output', '-e', '--error'] }],
  ['sudo', { valueOptions: ['-u', '--user', '-g', '--group', '-D', '--chdir'], assignments: true }],
  ['systemd-cat', { valueOptions: ['-t', '--identifier', '-p', '--priority', '--stderr-priority'] }],
  ['systemd-inhibit', { valueOptions: ['--what', '--who', '--why', '--mode'] }],
  ['taskset', { operands: 1 }],
  ['timeout', { valueOptions: ['-k', '--kill-after', '-s', '--signal'], operands: 1 }]
])

const bunValueOptions = ['--cwd', '--env-file', '-r', '--preload', '-c', '--config']

const assignment = /^[A-Za-z_]\w*=/u

const shellKeyword = /^(?:[!{]|do|then|else|elif|if|while|until|time)$/u

const dropWhile = (words: readonly string[], drops: (word: string) => boolean) => {
  const kept = words.findIndex(word => !drops(word))

  return kept === -1 ? [] : words.slice(kept)
}

const afterOptions = (words: readonly string[], valueOptions: readonly string[]) => {
  let index = 0

  while (words[index]?.startsWith('-')) {
    if (words[index] === '--') return words.slice(index + 1)
    index += valueOptions.includes(words[index] ?? '') ? 2 : 1
  }

  return words.slice(index)
}

/** The simple commands of a shell script, each as its words; none when it has a here-document, whose text is no command. */
const shellCommands = (script: string) => {
  if (script.includes('<<')) return []

  const token =
    /(?<comment>(?<![^\s;&|()])#[^\n]*)|(?<redirect>&>>?|>[>&|]?|<[&>]?)|(?<end>[;&|()\n])|(?<space>[^\S\n]+)|'(?<single>[^']*)'|"(?<double>(?:\\.|[^"\\])*)"|\\(?<escaped>.)|(?<plain>[^\s'"\\;&|()<>]+|.)/gsu

  const commands: string[][] = [[]]
  let word: string | undefined
  let redirected = false

  const endWord = () => {
    if (word === undefined) return

    if (!redirected) commands.at(-1)?.push(word)
    redirected = false
    word = undefined
  }

  for (const { groups = {} } of script.matchAll(token)) {
    const { comment, redirect, end, space, single, double, escaped, plain } = groups

    if (comment !== undefined) continue

    if (redirect !== undefined) {
      // The digits of `2>file` are a file descriptor, not a word.
      if (/^\d+$/u.test(word ?? '')) word = undefined
      endWord()
      redirected = true
    } else if (end !== undefined) {
      endWord()
      redirected = false
      commands.push([])
    } else if (space !== undefined) endWord()
    else if (escaped !== '\n')
      word = `${word ?? ''}${single ?? double?.replace(/\\([$`"\\\n])/gu, (_, char: string) => (char === '\n' ? '' : char)) ?? escaped ?? plain ?? ''}`
  }

  endWord()

  return commands.map(words => dropWhile(words, each => shellKeyword.test(each) || assignment.test(each)))
}

type Started = Pick<RunnerStart, 'runnerId' | 'apiUrl'>

const shellStarts = (args: readonly string[]): readonly Started[] => {
  let runsScript = false
  let readsInput = false
  let index = 0

  for (; /^[-+]./u.test(args[index] ?? ''); index += 1) {
    const option = args[index] ?? ''

    if (option === '--') {
      index += 1
      break
    }

    if (option === '--command') runsScript = true
    else if (option === '--rcfile' || option === '--init-file') index += 1
    else if (!option.startsWith('--')) {
      if (option.startsWith('-') && option.includes('c')) runsScript = true

      if (option.startsWith('-') && option.includes('s')) readsInput = true

      if (/o/iu.test(option)) index += 1
    }
  }

  if (runsScript) return shellCommands(args[index] ?? '').flatMap(runnerStarts)

  return readsInput ? [] : runnerStarts(args.slice(index))
}

/** The Runner `kitman` starts when given `args`, read as it reads them. */
const kitmanStarts = (args: readonly string[]): readonly Started[] => {
  if (args[0] !== 'runner' || args[1] !== 'start' || args.includes('-h')) return []

  return Result.match(
    Result.try(() => parseCommand(args)),
    {
      onFailure: () => [],
      onSuccess: ({ args: [positional], flags }) => {
        const runnerId = flags.runnerId ?? positional

        // A credential file names the Runner itself, whatever id is beside it.
        if (runnerId === undefined || flags.credentialFile !== undefined) return []

        return [{ runnerId, ...(flags.apiUrl === undefined ? undefined : { apiUrl: flags.apiUrl }) }]
      }
    }
  )
}

/** Each Runner the command `words` starts, itself or through the shells and launchers it names. */
const runnerStarts = (words: readonly string[]): readonly Started[] => {
  const [program = '', ...args] = words

  if (kitmanProgram.test(program)) return kitmanStarts(args)

  const name = program.slice(program.lastIndexOf('/') + 1)

  if (shells.has(name)) return shellStarts(args)

  if (name === 'bun') {
    const run = afterOptions(args, bunValueOptions)
    const [entry = '', ...entryArgs] = run[0] === 'run' ? afterOptions(run.slice(1), bunValueOptions) : run

    return kitmanProgram.test(entry) ? kitmanStarts(entryArgs) : []
  }

  if (name === 'mise')
    return /^(?:exec|x)$/u.test(args[0] ?? '') && args.includes('--')
      ? runnerStarts(args.slice(args.indexOf('--') + 1))
      : []

  const launcher = launchers.get(name)

  if (launcher === undefined) return []
  const afterLauncher = afterOptions(args, launcher.valueOptions ?? [])
  const options = args.slice(0, args.length - afterLauncher.length)

  // `command -v` only prints where a program is.
  if (name === 'command' && options.some(option => /^-\w*v/iu.test(option))) return []
  const operands = afterLauncher.slice(launcher.operands ?? 0)

  return runnerStarts(launcher.assignments === true ? dropWhile(operands, word => assignment.test(word)) : operands)
}

/** What a systemd unit assigns `key` in `[Service]`, in order; an empty assignment drops those before it. */
const unitAssignments = (definition: string, key: string) => {
  const assignments: string[] = []
  let continued = false

  for (const line of unitLines(definition, [key]).filter(each => each.assigns)) {
    const text = line.continues ? line.text.trimEnd().slice(0, -1) : line.text

    if (continued) assignments.push(`${assignments.pop() ?? ''} ${text}`)
    else assignments.push(text)
    continued = line.continues
  }

  const values = assignments.map(text => text.slice(text.indexOf('=') + 1).trim())

  return values.slice(values.lastIndexOf('') + 1)
}

const systemdEscapes = new Map([
  ['n', '\n'],
  ['t', '\t'],
  ['s', ' ']
])

const systemdUnescape = (text: string) =>
  text.replace(/\\(?:x([\da-f]{2})|(.))/giu, (_, hex: string | undefined, char = '') =>
    hex === undefined ? (systemdEscapes.get(char) ?? char) : String.fromCharCode(Number.parseInt(hex, 16))
  )

const systemdWords = (command: string) =>
  Array.from(command.matchAll(/(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\\.|[^\s'"\\])+/gu), ([word]) =>
    word.replace(
      /'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|((?:\\.|[^'"\\])+)/gu,
      (_, single?: string, double?: string, plain?: string) => systemdUnescape(single ?? double ?? plain ?? '')
    )
  )

/** The words of the one command a systemd unit runs, its specifiers and `$$` as written; none when it runs several. */
export const systemdCommand = (definition: string) => {
  const [command = '', ...others] = unitAssignments(definition, 'ExecStart')
  const words = systemdWords(command)

  // A lone semicolon separates several commands on one line.
  return others.length > 0 || words.includes(';') ? [] : words
}

const unescapeXml = (text: string) =>
  text
    .replace(/&#(?:x([\da-f]+)|(\d+));/giu, (_, hex: string | undefined, decimal = '') =>
      String.fromCodePoint(hex === undefined ? Number(decimal) : Number.parseInt(hex, 16))
    )
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&amp;/gu, '&')

/** A plist without the dictionaries inside its own, such as its environment, whose keys are not its settings. */
const topLevelKeys = (definition: string): string => {
  const outer = definition.replace(/^.*?<dict>/su, '')
  const without = outer.replace(/<dict>(?:(?!<dict>).)*?<\/dict>/gsu, '')

  return without === outer ? outer : topLevelKeys(`<dict>${without}`)
}

/** The command of a plist; its `Program`, if set, is run in place of the first of its `ProgramArguments`. */
const launchdCommand = (definition: string) => {
  const settings = topLevelKeys(definition.replace(/<string\s*\/>/gu, '<string></string>'))
  const program = /<key>Program<\/key>\s*<string>(.*?)<\/string>/su.exec(settings)?.[1]
  const programArguments = /<key>ProgramArguments<\/key>\s*<array>(.*?)<\/array>/su.exec(settings)?.[1] ?? ''

  const words = Array.from(programArguments.matchAll(/<string>(.*?)<\/string>/gsu), ([, word = '']) =>
    unescapeXml(word)
  )

  return program === undefined ? words : [unescapeXml(program), ...words.slice(1)]
}

const launchdEnvironment = (definition: string) => {
  const variables = /<key>EnvironmentVariables<\/key>\s*<dict>(.*?)<\/dict>/su.exec(definition)?.[1] ?? ''

  return Array.from(
    variables.matchAll(/<key>(.*?)<\/key>\s*<string>(.*?)<\/string>/gsu),
    ([, name = '', value = '']) => [unescapeXml(name), unescapeXml(value)] as const
  )
}

const systemdEnvironment = (definition: string, home: string) =>
  unitAssignments(definition, 'Environment')
    .flatMap(systemdWords)
    .map(word => {
      const [name = '', ...value] = word.split('=')

      return [name, value.join('=').replace(/%([%h])/gu, (_, specifier) => (specifier === '%' ? '%' : home))] as const
    })

const withoutComments = (platform: NodeJS.Platform, definition: string) =>
  platform === 'darwin' ? definition.replace(/<!--.*?-->/gsu, '') : definition.replace(/^\s*[#;].*\n?/gmu, '')

/** The command without systemd's prefixes, and without the process name an `@` among them puts second. */
const withoutSystemdPrefixes = ([first = '', ...rest]: readonly string[]) => {
  const prefixes = /^[-@:+!|]*/u.exec(first)?.[0] ?? ''

  return [first.slice(prefixes.length), ...(prefixes.includes('@') ? rest.slice(1) : rest)]
}

/**
 * The one Runner a systemd unit, its drop-ins after it, or a launchd plist starts. None when it runs something else,
 * several commands or Runners, or `kitman` in a way not known here, such as from a script file.
 */
export const serviceRunnerStart = (platform: NodeJS.Platform, definition: string): RunnerStart | undefined => {
  const effective = withoutComments(platform, definition)

  if (effective.includes('KITMAN_RUNNER_CREDENTIAL_FILE')) return undefined

  const command = platform === 'darwin' ? launchdCommand(effective) : systemdCommand(effective)
  const starts = runnerStarts(platform === 'darwin' ? command : withoutSystemdPrefixes(command))
  const [started] = starts

  if (started === undefined || starts.some(({ runnerId }) => runnerId !== started.runnerId)) return undefined

  return {
    ...started,
    program: command[0] ?? '',
    apiUrlUnread:
      starts.some(({ apiUrl }) => apiUrl !== started.apiUrl) ||
      (started.apiUrl === undefined && effective.includes('KITMAN_API_URL'))
  }
}

/** The variables a service's own definition sets for a user whose home is `home`; those of an `EnvironmentFile=` are not read. */
export const serviceEnvironment = (platform: NodeJS.Platform, definition: string, home: string) => {
  const effective = withoutComments(platform, definition)

  return new Map(platform === 'darwin' ? launchdEnvironment(effective) : systemdEnvironment(effective, home))
}
