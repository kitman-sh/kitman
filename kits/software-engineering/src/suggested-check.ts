import { ApprovedCheck, CheckName, StepFailed, type VerifyResult } from '@kitman-sh/sdk/loop'
import * as Schema from 'effect/Schema'

/** A check an agent names, held to what Kitman accepts of a check it runs. */
export const SuggestedCheck = Schema.Struct({
  name: ApprovedCheck.fields.name,
  command: ApprovedCheck.fields.command,
  workingDirectory: ApprovedCheck.fields.workingDirectory,
  partOf: ApprovedCheck.fields.partOf
})

type SuggestedCheck = typeof SuggestedCheck.Type

// Kitman's refusals of a check an agent named; a refusal for anything else, such as a Run without a repository, renames nothing.
const checkRefusals = ['Already a check of this repository with another command', 'Two checks named', 'Could not start']

/** Kitman refused a check an agent named: for its name, such as a repository check's with another command, or a command that did not start. */
export const refusedCheck = (error: StepFailed) =>
  error.code === 'step_refused' && checkRefusals.some(refusal => error.reason.startsWith(refusal))

const sameCommand = (one: SuggestedCheck, other: SuggestedCheck) =>
  one.command === other.command && one.workingDirectory === other.workingDirectory

/** Refuses, as Kitman would, checks an agent named that share a name with different commands. */
export const clashingChecks = (step: string, checks: readonly SuggestedCheck[]) => {
  const twice = [
    ...new Set(
      checks.flatMap((check, index) =>
        checks.slice(0, index).some(other => other.name === check.name && !sameCommand(other, check))
          ? [check.name]
          : []
      )
    )
  ]

  return twice.length === 0
    ? undefined
    : new StepFailed({
        step,
        code: 'step_refused',
        reason: `Two checks named with different commands: ${twice.join(', ')}; give each check its own name`
      })
}

/** The checks an agent named that could not start on the tree `result` verified. */
export const unstartedChecks = (result: VerifyResult, named: readonly SuggestedCheck[]) =>
  result.checks.filter(
    check => check.notStarted === true && named.some(one => one.name === check.name && one.command === check.command)
  )

/** Kitman refuses checks an agent named that could not start, with what it can run instead. */
export const unstartedRefusal = (step: string, result: VerifyResult, named: readonly SuggestedCheck[]) => {
  const unstarted = unstartedChecks(result, named)

  return unstarted.length === 0
    ? undefined
    : new StepFailed({
        step,
        code: 'step_refused',
        reason: [
          `Could not start: ${unstarted.map(check => `${check.name}: \`${check.command}\` printed ${JSON.stringify(check.outputTail ?? '')}`).join('; ')}`,
          (result.runnable ?? []).length === 0
            ? 'The repository has no checks'
            : `Its checks are ${(result.runnable ?? []).map(shownCheck).join('; ')}`
        ].join('. ')
      })
}

export const Renamed = Schema.Struct({
  renamed: Schema.Record(Schema.String, CheckName),
  /** A command that starts, for a check that did not, keyed by its number. */
  commands: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        command: SuggestedCheck.fields.command,
        workingDirectory: SuggestedCheck.fields.workingDirectory,
        partOf: SuggestedCheck.fields.partOf
      })
    )
  )
})

const shownCheck = (check: SuggestedCheck) =>
  `${check.name}: \`${check.command}\`${check.workingDirectory === undefined ? '' : ` in ${check.workingDirectory}`}`

const numbered = (check: SuggestedCheck, index: number) => `${index + 1}. ${shownCheck(check)}`

export const renamePrompt = (reason: string, named: readonly SuggestedCheck[], kept: readonly SuggestedCheck[] = []) =>
  [
    `Kitman will not run the checks you named: ${reason}`,
    ['You named:', ...named.map(numbered)].join('\n'),
    ...(kept.length === 0
      ? []
      : [['These keep their names:', ...kept.map(check => `- ${shownCheck(check)}`)].join('\n')]),
    "Give in `renamed`, keyed by each one's number, a new name of letters, digits, `.`, `_`, `:` and `-` that no other check has, for each you rename. Kitman keeps each command and runs it under its new name, except one that could not start: give it, in `commands` under its number, a command that runs in this repository, or one of its checks exactly with that check's name. Change nothing in the workspace."
  ].join('\n\n')

/** The checks under the names `renamed` gives them by number, with the commands it gives those that did not start. */
export const renamedChecks = (named: readonly SuggestedCheck[], renamed: typeof Renamed.Type) =>
  named.map((check, index) => {
    const key = String(index + 1)
    const run = renamed.commands?.[key] ?? check
    const partOf = run.partOf ?? check.partOf

    return {
      name: renamed.renamed[key] ?? check.name,
      command: run.command,
      ...(run.workingDirectory === undefined ? undefined : { workingDirectory: run.workingDirectory }),
      ...(partOf === undefined ? undefined : { partOf })
    }
  })
