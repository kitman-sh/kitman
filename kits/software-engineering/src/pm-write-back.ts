import {
  applyDecisionWriteBacks,
  type DecisionWriteBackGrounds,
  decisionWriteBackGrounds,
  type StepFailed
} from '@kitman-sh/sdk/loop'
import type { PmFact, RecordedWriteBack } from '@kitman/core'
import { WriteBackItem } from '@kitman/core/decision'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { pm } from './agents'
import { action } from './pm-action'
import { clipped, Reason } from './pm-reason'

export const WriteBackOutput = Schema.Struct({
  writeBacks: Schema.Array(WriteBackItem),
  reason: Schema.optionalKey(Reason)
})

export type WriteBackOutput = typeof WriteBackOutput.Type

const quoted = (text: string) => text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/u).map(line => `  > ${line}`)

const conversationLines = (conversation: NonNullable<DecisionWriteBackGrounds['conversation']>) =>
  conversation.flatMap(({ by, words, drafted }) => [
    `- ${by === 'person' ? 'A person' : 'The Run that asked'}:`,
    ...quoted(words),
    ...(drafted === undefined
      ? []
      : [
          `  It drafted an option, answered with "${drafted.optionId}":`,
          ...quoted(`${drafted.label}: ${drafted.consequence}`)
        ])
  ])

const taskLines = (tasks: NonNullable<DecisionWriteBackGrounds['mission']>['tasks']) =>
  tasks.length === 0
    ? 'No Tasks are in this Mission.'
    : tasks
        .map(task =>
          [
            `- ${task.key} (${task.id}) [${task.stateName} / ${task.stateCategory}]${task.domain === undefined ? '' : ` [${task.domain}]`}: ${task.title}`,
            task.promise === undefined ? undefined : `  Promise: ${task.promise}`,
            task.description === undefined ? undefined : `  Description: ${task.description}`,
            task.acceptanceCriteria.length === 0
              ? undefined
              : `  Acceptance criteria:\n${task.acceptanceCriteria.map(item => `  - ${item}`).join('\n')}`,
            task.outOfScope.length === 0
              ? undefined
              : `  Out of scope:\n${task.outOfScope.map(item => `  - ${item}`).join('\n')}`
          ]
            .filter(line => line !== undefined)
            .join('\n')
        )
        .join('\n\n')

const tasteMemoryLines = (memories: DecisionWriteBackGrounds['tasteMemories']) =>
  memories.length === 0
    ? 'No accepted Taste Memories are visible.'
    : memories.map(memory => `- ${memory.id} (${memory.scopeLabel}): ${memory.content.trim()}`).join('\n')

/** The prompt for `write_back:<decisionId>`: Decision, Question, conversation, Mission/Tasks, Vision, and Taste Memories. */
export const writeBackPrompt = (grounds: DecisionWriteBackGrounds) => {
  const { decision, question, conversation, mission, vision, tasteMemories } = grounds

  return [
    `A person settled Decision ${decision.id} (${decision.scopeType} ${decision.scopeId}). Decide what to write back going forward so the record stays current with their choice.`,
    '## Decision',
    [
      `Id: ${decision.id}`,
      `Scope: ${decision.scopeType} ${decision.scopeId}`,
      decision.kind === undefined ? undefined : `Kind: ${decision.kind}`,
      `Title: ${decision.title}`,
      decision.choice?.optionId === undefined
        ? `Choice: ${decision.decision}`
        : `Choice: ${decision.choice.optionId} — ${decision.choice.label}`,
      `Rationale: ${decision.rationale}`
    ]
      .filter(line => line !== undefined)
      .join('\n'),
    ...(question === undefined
      ? []
      : [
          '## Question',
          [
            question.prompt,
            question.optionDetails === undefined
              ? question.options === undefined
                ? undefined
                : `Options: ${question.options.map(option => `"${option}"`).join(', ')}`
              : [
                  'Options:',
                  ...question.optionDetails.map(option => `- ${option.id}: ${option.label}. ${option.consequence}`)
                ].join('\n'),
            question.blocks === undefined || question.blocks.length === 0
              ? undefined
              : `Blocks:\n${JSON.stringify(question.blocks)}`
          ]
            .filter(line => line !== undefined)
            .join('\n\n')
        ]),
    ...(conversation === undefined || conversation.length === 0
      ? []
      : ['## Conversation on the Question', conversationLines(conversation).join('\n')]),
    ...(mission === undefined
      ? []
      : [
          '## Mission',
          [
            `${mission.name} (${mission.id})`,
            mission.problem === undefined ? 'Problem: not set.' : `Problem: ${mission.problem}`,
            mission.promise === undefined ? 'Promise: not set.' : `Promise: ${mission.promise}`,
            mission.scope === undefined
              ? 'Scope: not set.'
              : [
                  'Scope:',
                  ...mission.scope.in.map(item => `- in: ${item}`),
                  ...mission.scope.out.map(item => `- out: ${item}`)
                ].join('\n'),
            '### Tasks',
            taskLines(mission.tasks)
          ].join('\n\n')
        ]),
    ...(vision === undefined
      ? []
      : [
          '## Vision',
          `${vision.name} (${vision.id})${vision.description === undefined ? '' : `\n\n${vision.description}`}`
        ]),
    '## Taste Memories',
    'Accepted Taste Memories visible to this Mission or Vision. Propose a Taste Memory ONLY for taste no accepted one already holds.',
    tasteMemoryLines(tasteMemories),
    '## Write Back',
    [
      'Return `writeBacks` with zero or more entries, or an empty array with `reason`:',
      '- `{ kind: "mission", problem?, scope?: { in: string[], out: string[] }, promise? }`: updates the Mission. A Mission\'s `promise` or `scope` changes ONLY citing a person\'s Decision on that Mission.',
      '- `{ kind: "vision", description }`: updates the Vision\'s description (Vision Decisions only).',
      '- `{ kind: "task_replanned", taskId, description?, acceptanceCriteria?, toBacklog? }`: updates an affected open Task, optionally moving it to Backlog.',
      '- `{ kind: "task_filed", title, promise, outOfScope, acceptanceCriteria, domain }`: files a Task into the Mission\'s Backlog, e.g. for a guide or ADR change or new work.',
      '- `{ kind: "taste_memory_proposed", content }`: proposes a Taste Memory ONLY when this decision generalizes to taste no accepted Taste Memory above already holds.'
    ].join('\n')
  ].join('\n\n')
}

const skipCodes: ReadonlySet<string> = new Set([
  'not_the_pm',
  'not_found',
  'write_back_not_person_decision',
  'write_back_decision_not_active'
])

const isSkipped = (failed: StepFailed) => failed.code !== undefined && skipCodes.has(failed.code)

const factForRecorded = (
  decisionId: string,
  scopeType: 'mission' | 'vision',
  scopeId: string,
  entry: RecordedWriteBack
): PmFact => {
  const scope = scopeType === 'mission' ? { missionId: scopeId } : { visionId: scopeId }

  if (entry.status === 'applied') {
    const [touched] = entry.ids

    return {
      kind: 'write_back_applied',
      decisionId,
      writeBackKind: entry.kind,
      ...(entry.kind === 'mission' && touched !== undefined
        ? { missionId: touched }
        : entry.kind === 'vision' && touched !== undefined
          ? { visionId: touched }
          : entry.kind === 'task_replanned' || entry.kind === 'task_filed'
            ? { ...scope, ...(touched === undefined ? undefined : { taskId: touched }) }
            : entry.kind === 'taste_memory_proposed'
              ? { ...scope, ...(touched === undefined ? undefined : { memoryId: touched }) }
              : scope),
      ...(entry.fields === undefined ? undefined : { fields: entry.fields })
    }
  }

  return {
    kind: 'write_back_refused',
    decisionId,
    writeBackKind: entry.kind,
    ...scope,
    cause: {
      kind: 'refused',
      detail: clipped(entry.reason ?? 'Refused'),
      ...(entry.code === undefined ? undefined : { rule: entry.code })
    }
  }
}

/**
 * Runs the owning PM's `write_back:<decisionId>` turn on a person's Decision, applies each write-back with Kitman's
 * warrant check, and journals typed PM action facts for each applied, refused, or skipped result.
 */
export const writeBackDecision = (decisionId: string, expectedScope: 'mission' | 'vision', at: string) =>
  Effect.gen(function* () {
    const grounds = yield* decisionWriteBackGrounds(`write_back_grounds:${decisionId}`, decisionId).pipe(
      Effect.asSome,
      Effect.catchTag('StepFailed', failed => {
        if (isSkipped(failed)) return Effect.succeedNone

        return Effect.as(
          action(`write_back_skipped:${decisionId}`, {
            v: 1,
            at,
            kind: 'write_back_skipped',
            subject: { type: expectedScope, id: decisionId },
            reason: clipped(`Could not read write-back grounds: ${failed.reason}`),
            fact: {
              kind: 'write_back_skipped',
              decisionId,
              detail: clipped(`Could not read write-back grounds: ${failed.reason}`)
            }
          }),
          Option.none()
        )
      })
    )

    if (Option.isNone(grounds)) return

    const { decision } = grounds.value

    if (decision.scopeType !== expectedScope) return

    const subject =
      decision.scopeType === 'mission'
        ? ({ type: 'mission', id: decision.scopeId } as const)
        : ({ type: 'vision', id: decision.scopeId } as const)

    const scopeField =
      decision.scopeType === 'mission' ? { missionId: decision.scopeId } : { visionId: decision.scopeId }

    const journalSkipped = (detail: string) =>
      action(`write_back_skipped:${decisionId}`, {
        v: 1,
        at,
        kind: 'write_back_skipped',
        subject,
        reason: clipped(detail),
        fact: { kind: 'write_back_skipped', decisionId, ...scopeField, detail: clipped(detail) }
      })

    const decided = yield* pm(`write_back:${decisionId}`, {
      prompt: writeBackPrompt(grounds.value),
      output: WriteBackOutput
    }).pipe(
      Effect.asSome,
      Effect.catchTags({
        StepFailed: failed => Effect.as(journalSkipped(`Write-back step failed: ${failed.reason}`), Option.none()),
        OutputInvalid: invalid =>
          Effect.as(journalSkipped(`Write-back output was invalid: ${invalid.message}`), Option.none())
      })
    )

    if (Option.isNone(decided)) return

    const { writeBacks, reason } = decided.value

    if (writeBacks.length === 0) return yield* journalSkipped(reason ?? 'No write-back needed.')

    const applied = yield* applyDecisionWriteBacks(`apply_write_back:${decisionId}`, {
      decisionId,
      items: writeBacks,
      ...(reason === undefined ? undefined : { reason })
    }).pipe(
      Effect.asSome,
      Effect.catchTag('StepFailed', failed =>
        Effect.as(journalSkipped(`Kitman refused write-back: ${failed.reason}`), Option.none())
      )
    )

    if (Option.isNone(applied)) return

    for (const [index, entry] of applied.value.entries()) {
      const fact = factForRecorded(decisionId, decision.scopeType, decision.scopeId, entry)

      yield* action(`${fact.kind}:${decisionId}:${index}`, {
        v: 1,
        at,
        kind: fact.kind,
        subject,
        ...(entry.reason === undefined ? undefined : { reason: clipped(entry.reason) }),
        fact
      })
    }
  })
