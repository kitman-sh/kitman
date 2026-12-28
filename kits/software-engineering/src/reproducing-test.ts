import { StepFailed, type VerifyResult, type VerifyTier } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { type NotSetUp, type RanAgain, type RerunFailed, setUp } from './set-up'
import { SuggestedCheck } from './suggested-check'

type Check = typeof SuggestedCheck.Type

/** The one test a reproducing check runs: its file, and the title its runner filters on. */
export const BoundTest = Schema.Struct({ file: Schema.String, title: Schema.String })

export type BoundTest = typeof BoundTest.Type

/** `quoted`: the word starts in quotes, so it is no flag even when it reads as one. */
type Word = { readonly value: string; readonly quoted: boolean; readonly operator: boolean }

// Inside double quotes a POSIX shell drops the backslash only before these.
const escapableInDoubleQuotes = new Set(['"', '\\', '$', '`', '\n'])

const operatorChars = new Set([';', '|', '&'])

// `&` after a redirection, as in `2>&1`, or before one, as in `&>out`, joins no commands.
const isOperatorAt = (command: string, at: number) => {
  const char = command[at] ?? ''

  if (!operatorChars.has(char)) return false

  return char !== '&' || (!/[<>]/u.test(command[at - 1] ?? '') && command[at + 1] !== '>')
}

/** The command's words as a POSIX shell splits them, its control operators, such as `&&` and `|`, words of their own. */
const wordsOf = (command: string): readonly Word[] => {
  const found: Word[] = []
  let value: string | undefined
  let quoted = false
  let quote: "'" | '"' | undefined

  const ended = () => {
    if (value !== undefined) found.push({ value, quoted, operator: false })
    value = undefined
    quoted = false
  }

  for (let at = 0; at <= command.length; at++) {
    const char = command[at]

    if (quote !== undefined && char !== undefined) {
      const next = command[at + 1]

      if (char === quote) quote = undefined
      else if (quote === '"' && char === '\\' && next !== undefined && escapableInDoubleQuotes.has(next)) {
        // A backslash and newline continue the line, so both go.
        if (next !== '\n') value += next
        at++
      } else value += char

      continue
    }

    if (char === undefined || /\s/u.test(char)) {
      ended()

      continue
    }

    if (isOperatorAt(command, at)) {
      ended()
      let operator = char

      while (isOperatorAt(command, at + 1)) operator += command[++at]
      found.push({ value: operator, quoted: false, operator: true })

      continue
    }

    const starting = value === undefined
    value ??= ''

    if (char === "'" || char === '"') {
      quote = char
      quoted ||= starting
    } else if (char === '\\' && command[at + 1] === '\n') at++
    else if (char === '\\' && command[at + 1] !== undefined) value += command[++at] ?? ''
    else value += char
  }

  return found
}

// The flags test runners filter tests by title with: vitest, jest, bun, mocha, playwright, pytest and go.
const titleFlags = new Set(['-t', '--testNamePattern', '--test-name-pattern', '-g', '--grep', '-k', '-run'])

// Flags whose next word is a package, config, setup file or directory, never the test file.
const valueFlags = new Set([
  '--filter',
  '-F',
  '--config',
  '-c',
  '--project',
  '--root',
  '--rootDir',
  '--rootdir',
  '--dir',
  '--cwd',
  '-C',
  '--workspace',
  '--reporter',
  '--outputFile',
  '--selectProjects',
  '--preload',
  '--require',
  '-r',
  '--import',
  '--loader',
  '--setupFiles',
  '--setup-files',
  '--globalSetup',
  '--env-file',
  '--tsconfig',
  '--tsconfig-override',
  '-p',
  '--confcutdir'
])

// Go's flags that take a value as their next word.
const goValueFlags = new Set([
  '-count',
  '-timeout',
  '-tags',
  '-p',
  '-parallel',
  '-coverprofile',
  '-o',
  '-exec',
  '-cpu',
  '-skip',
  '-bench',
  '-benchtime'
])

const shells = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])

const flagOf = (word: string) => word.split('=', 1)[0] ?? word

const isFlag = (word: Word) => !word.quoted && word.value.startsWith('-')

type Filter = { readonly title: string; readonly words: readonly number[] }

/**
 * The title filter the command runs with; null when it has one that names no single title, as `-t ''`, `-t --bail`
 * or two filters.
 */
const titleFilter = (words: readonly Word[], flags: ReadonlySet<string>): Filter | null | undefined => {
  const filters = words.flatMap((word, index): (Filter | null)[] => {
    const flag = flagOf(word.value)

    if (word.quoted || !flags.has(flag)) return []

    const inline = word.value.includes('=')
    const value = inline ? { ...word, value: word.value.slice(flag.length + 1) } : words[index + 1]

    return value === undefined || value.operator || value.value.trim() === '' || (!inline && isFlag(value))
      ? [null]
      : [{ title: value.value, words: inline ? [index] : [index, index + 1] }]
  })

  const [filter] = filters

  return filters.length > 1 ? null : filter
}

const isTestFile = (word: Word) => {
  const path = word.value.split('::', 1)[0] ?? word.value
  const name = path.split('/').at(-1) ?? path

  return (
    !isFlag(word) &&
    /\.[A-Za-z0-9]+$/u.test(path) &&
    !/\.config\.[A-Za-z0-9]+$/u.test(name) &&
    /(?:^|[/_.-])(?:test|tests|spec)(?:[/_.-]|$)/u.test(path)
  )
}

const isEnvAssignment = (word: Word) => /^[A-Za-z_]\w*=/u.test(word.value)

const isRedirection = (word: Word) => !word.quoted && /^\d*[<>]/u.test(word.value)

const programName = (word: Word | undefined) => word?.value.split('/').at(-1)

/** The index of the first word that is an argument of the program run, past its environment and any shell running a script. */
const argumentsFrom = (words: readonly Word[]) => {
  const program = words.findIndex(word => !isEnvAssignment(word))

  if (!shells.has(programName(words[program]) ?? '')) return program + 1

  const script = words.findIndex((word, index) => index > program && !isFlag(word))

  return script === -1 ? words.length : script + 1
}

/** The words that are neither title filters, redirections nor the values of flags. */
const operands = (words: readonly Word[], from: number, filter: Filter | undefined, flags: ReadonlySet<string>) =>
  words.filter((word, index) => {
    const before = words[index - 1]

    return (
      index >= from &&
      !filter?.words.includes(index) &&
      !isRedirection(word) &&
      !(before !== undefined && isRedirection(before) && /^\d*[<>]+&?$/u.test(before.value)) &&
      !(before !== undefined && !before.quoted && flags.has(before.value))
    )
  })

// `go test` names one package and filters on a test's name with `-run`.
const goBinding = (words: readonly Word[], from: number): BoundTest | undefined => {
  const filter = titleFilter(words, new Set(['-run', '--run']))

  if (filter == null) return undefined

  const packages = operands(words, from, filter, goValueFlags).filter(word => !isFlag(word))
  const [only] = packages

  return only === undefined || packages.length !== 1 || only.value.includes('...')
    ? undefined
    : { file: only.value, title: filter.title }
}

const bindingOf = (command: string): BoundTest | undefined => {
  const words = wordsOf(command)

  if (words.some(word => word.operator)) return undefined

  const from = argumentsFrom(words)

  if (programName(words[from - 1]) === 'go' && words[from]?.value === 'test') return goBinding(words, from + 1)

  const filter = titleFilter(words, titleFlags)

  if (filter === null) return undefined

  const files = operands(words, from, filter, valueFlags).filter(isTestFile)
  const [fileWord] = files

  if (fileWord === undefined || files.length !== 1) return undefined

  // pytest names one test as its file and node id, `tests/test_cache.py::test_locale`.
  const [file = fileWord.value, ...node] = fileWord.value.split('::')
  const title = filter?.title ?? node.join('::')

  return title.trim() === '' ? undefined : { file, title }
}

/** The test a check's command runs; none when it names no single test file and title, or runs more than one command. */
export const boundTest = (check: Check): BoundTest | undefined => bindingOf(check.command)

const repositoryRoot = new Set(['.', './'])

/** A reproducing check's new command, and the directory it runs in. */
export const Rebinding = Schema.Struct({
  command: SuggestedCheck.fields.command,
  workingDirectory: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
    description: "The directory the command runs in, relative to the repository's root; `.` for the root itself."
  })
})

export type Rebinding = typeof Rebinding.Type

const shownCheck = (check: Check) =>
  `${check.name} (\`${check.command}\`${check.workingDirectory === undefined ? '' : ` in ${check.workingDirectory}`})`

const workingDirectoryGuidance =
  "and in `workingDirectory` the directory that command runs in, relative to the repository's root, `.` for the root itself"

/** Tells an agent changing the code how to re-bind the reproducing check when it renames or moves its test. */
export const rebindPrompt = (reproducing: Check) =>
  `The bug's reproducing check ${shownCheck(reproducing)} runs only its test. If you rename or move that test, or it is no longer where the check names it, give in \`reproducing\` the command that runs only it now, naming its file and filtering on its exact title, ${workingDirectoryGuidance}. Kitman runs it on the workspace you leave.`

/** The reproducing check run by the command given, under its name, in the directory given. */
export const rebound = (reproducing: Check, given: Rebinding): Check => ({
  name: reproducing.name,
  command: given.command,
  ...(repositoryRoot.has(given.workingDirectory) ? undefined : { workingDirectory: given.workingDirectory }),
  ...(reproducing.partOf === undefined ? undefined : { partOf: reproducing.partOf })
})

const sameRun = (one: Check, other: Check) =>
  one.command === other.command && one.workingDirectory === other.workingDirectory && one.partOf === other.partOf

/** The re-bound check, when it runs another command or directory, or is part of another check, than the reproducing check did. */
export const changedCheck = (reproducing: Check | undefined, now: Check | undefined) =>
  reproducing === undefined || now === undefined || sameRun(reproducing, now) ? undefined : now

const unboundReason = (check: Check) =>
  `The reproducing check ${shownCheck(check)} does not name one test file and filter on one exact title, so it would not run only the test reproducing the bug`

const bindPrompt = (check: Check) =>
  [
    `${unboundReason(check)}.`,
    `Give in \`command\` the one command that runs only that test with the runner its package's test script uses, naming the test's file and filtering on its exact title, ${workingDirectoryGuidance}. Change nothing in the workspace.`
  ].join('\n\n')

/** Refuses a reproducing check bound to no single test. */
export const unboundRefusal = (step: string, check: Check) =>
  new StepFailed({ step, code: 'step_refused', reason: unboundReason(check) })

/**
 * The reproducing check, bound to one test; one that is not is asked for again once, then refused with the reason, so a
 * check that runs no single test is caught where it is written.
 */
export const boundCheck = <E, R>(
  step: string,
  check: Check,
  ask: (prompt: string) => Effect.Effect<Rebinding, E, R>
): Effect.Effect<Check, E | StepFailed, R> =>
  boundTest(check) !== undefined
    ? Effect.succeed(check)
    : Effect.flatMap(ask(bindPrompt(check)), given => {
        const again = rebound(check, given)

        return boundTest(again) === undefined ? Effect.fail(unboundRefusal(step, again)) : Effect.succeed(again)
      })

/** The check ran no test on the tree verified: its command could not start, or its title or file matched none. */
export const ranNoTest = (result: VerifyResult, check: Check) =>
  result.checks.some(entry => entry.name === check.name && entry.notStarted === true)

/** The check's result on the tree verified when the checkout lacks the program it runs, so it ran no test of any kind. */
export const startFailure = (result: VerifyResult, check: Check) =>
  result.checks.find(entry => entry.name === check.name && entry.couldNotStart === true)

type Failure = NonNullable<ReturnType<typeof startFailure>>

const shownLength = 500

const namesMissing =
  /cannot (?:find|be found)|could not|couldn't|not (?:found|recognized|installed)|no such|no version is set|permission denied|seem to (?:have been|be)|no module named|failed to load|missing|mise error/iu

/** The command a package runner echoes before it runs it, whose test title may hold any words. */
const echoedCommand = /^(?:[^|]{1,300} \| |\S+ [\w:.-]+: )?[$>] /u

/** The part of what a check printed that names what is missing, which a long stack trace may follow; else its end. */
const shownOutput = (output: string) => {
  const printed = output.trim()
  const lines = printed.split('\n')
  const missing = lines.findIndex(line => !echoedCommand.test(line) && namesMissing.test(line))

  return printed.length <= shownLength || missing === -1
    ? printed.slice(-shownLength)
    : lines.slice(missing).join('\n').slice(0, shownLength)
}

const couldNotStartOn = (check: Check, failure: Failure, where: string) =>
  `The reproducing check ${shownCheck(check)} could not start on ${where}, so it ran no test: it printed ${JSON.stringify(shownOutput(failure.outputTail ?? ''))}. Its test did not move: the checkout lacks what the command runs, such as its packages`

const setupGuidance =
  "Give the repository a `setup` command that installs what the check needs, in `commands` of the kitman.config.ts at the head of the Run's base branch. Kitman runs it in this Run's checkout before the check, and that checkout lacks files the base branch gained since, so write the install itself there, such as `npm ci --prefix web`, not the name of a script or task you add with it."

/** What the checkout lacks, and why the last run again never reached the check, when it did not. */
const setupProblem = (check: Check, failure: Failure, where: string, rerunFailed: string | undefined) =>
  [
    `${couldNotStartOn(check, failure, where)}.`,
    ...(rerunFailed === undefined ? [] : [`Running it again failed before the check started: ${rerunFailed}`]),
    setupGuidance
  ].join('\n\n')

const setupPrompt = (problem: string) =>
  `${problem} Then run the check again: the Run keeps the work done so far, and runs only the check and the checks verified with it.`

const setupRefusal = (step: string, problem: string) =>
  new StepFailed({ step, code: 'check_not_started', reason: problem })

/** Has a person set the checkout up as `prompt` says and the check run again. */
export type SetUp<E, R> = (prompt: string, check: Check) => Effect.Effect<RanAgain | RerunFailed | NotSetUp, E, R>

/** `setUp` with the check run where its caller verified it. */
export const setUpWith =
  (where: {
    readonly revision?: string
    readonly checks?: readonly string[]
    readonly tier?: VerifyTier
    readonly suggested?: readonly Check[]
    readonly extra?: readonly Check[]
  }) =>
  (prompt: string, check: Check) =>
    setUp({ prompt, run: { check, ...where } })

/** What verify found once the check started; until then a person is asked to set the checkout up, and may stop. */
export const started = <E, R>(
  step: string,
  check: Check,
  where: string,
  verified: VerifyResult,
  setUpFor: SetUp<E, R>
): Effect.Effect<VerifyResult, E | StepFailed, R> =>
  Effect.gen(function* () {
    let found = verified
    let rerunFailed: string | undefined

    for (let failure = startFailure(found, check); failure !== undefined; failure = startFailure(found, check)) {
      const problem = setupProblem(check, failure, where, rerunFailed)
      const again = yield* setUpFor(setupPrompt(problem), check)

      if (again._tag === 'NotSetUp') return yield* setupRefusal(step, problem)

      if (again._tag === 'RanAgain') found = again.verified
      rerunFailed = again._tag === 'RerunFailed' ? again.reason : undefined
    }

    return found
  })

const ranNone = (check: Check, where: string) => `The reproducing check ${shownCheck(check)} ran no test on ${where}`

const relocatePrompt = (check: Check, where: string) =>
  [
    `${ranNone(check, where)}: the test it names was renamed, moved or deleted, by you or by an earlier Run on this branch.`,
    `Find that test where it is now, and give in \`command\` the one command that runs only it, naming its file and filtering on its exact title, ${workingDirectoryGuidance}. Change nothing in the workspace.`
  ].join('\n\n')

const goneRefusal = (step: string, check: Check, again: Check, where: string) =>
  new StepFailed({
    step,
    code: 'step_refused',
    reason: `${ranNone(check, where)}, nor did it re-bound to ${shownCheck(again)}: the test moved or is gone; put it back or re-bind the check to where it is now`
  })

type Ask<E, R> = (name: 'rebind' | 'relocate', prompt: string) => Effect.Effect<Rebinding, E, R>

type Run<E, R> = (attempt: 'first' | 'again', check: Check) => Effect.Effect<VerifyResult, E, R>

/**
 * The reproducing check re-bound by the agent asked once after `found` shows it ran no test on `where`, and what verify
 * found running it there; refused with the reason when it still runs no single test, so the check never weakens to run
 * more than it. A check that could not start there did not move: a person is asked to set the checkout up instead.
 */
export const relocated = <E, R, F, S, G, T>(
  step: string,
  check: Check,
  where: string,
  found: VerifyResult,
  agent: Ask<E, R>,
  run: Run<F, S>,
  setUpFor: SetUp<G, T>
): Effect.Effect<{ readonly check: Check; readonly verified: VerifyResult }, E | F | G | StepFailed, R | S | T> =>
  Effect.gen(function* () {
    const verified = yield* started(step, check, where, found, setUpFor)

    if (!ranNoTest(verified, check)) return { check, verified }

    const again = rebound(check, yield* agent('relocate', relocatePrompt(check, where)))

    if (boundTest(again) === undefined) return yield* unboundRefusal(step, again)

    const verifiedAgain = yield* started(step, again, where, yield* run('again', again), setUpFor)

    return ranNoTest(verifiedAgain, again)
      ? yield* goneRefusal(step, check, again, where)
      : { check: again, verified: verifiedAgain }
  })

/**
 * The reproducing check bound to one test that runs on the workspace an agent wrote, re-bound by that agent when it
 * names none or its test ran there no more; refused with the reason otherwise, so a renamed, moved or deleted test is
 * caught where it is written. A workspace back at the base tree keeps it, since the base never had its test.
 */
export const runningCheck = <E, R, F, S, G, T>(
  step: string,
  check: Check,
  agent: Ask<E, R>,
  run: Run<F, S>,
  setUpFor: SetUp<G, T>
): Effect.Effect<Check, E | F | G | StepFailed, R | S | T> =>
  Effect.gen(function* () {
    const bound = yield* boundCheck(step, check, prompt => agent('rebind', prompt))
    const verified = yield* run('first', bound)

    return verified.unchanged !== true && ranNoTest(verified, bound)
      ? (yield* relocated(step, bound, 'the workspace', verified, agent, run, setUpFor)).check
      : bound
  })
