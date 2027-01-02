import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { buildProgramStepBrief } from './runner.service'

describe('buildProgramStepBrief contextPack persistence (KIT-839)', () => {
  it.effect('persists contextPack.contextPackId, mode, and contentMarkdown on live Task Step briefs', () =>
    Effect.gen(function* () {
      const stepAttemptId = createId()
      const runId = createId()
      const taskId = createId()
      const workspaceId = createId()
      const userId = createId()
      const contextPackId = createId()
      const contentMarkdown = 'Task context: keep session validation strict.'
      const now = toDate(1_700_000_000_000)

      const brief = yield* buildProgramStepBrief(
        {
          contextPacks: {
            generate: (_actor, receivedTaskId, input, run) =>
              Effect.sync(() => {
                expect(receivedTaskId).toBe(taskId)
                expect(input).toEqual({ mode: 'implementation' })
                expect(run.runId).toBe(runId)

                return {
                  contextPackId,
                  mode: 'implementation',
                  contentMarkdown
                }
              })
          },
          standingOrdersOfRun: () => Effect.succeed([]),
          kitArchivesOf: () => Effect.succeed([])
        },
        {
          lineageArtifacts: () => Effect.succeed([]),
          taskArtifacts: () => Effect.succeed([]),
          lineageAnswers: () => Effect.succeed([])
        },
        // SAFETY: minimal claimed agent Step fixture covering the fields buildProgramStepBrief reads.
        {
          attempt: { id: stepAttemptId },
          run: {
            id: runId,
            workspaceId,
            taskId,
            repoBindingId: null,
            loopId: 'build',
            kitPinsJson: null,
            triggerJson: { metadata: { requestedByUserId: userId } }
          },
          launch: {
            harness: 'pi',
            model: 'claude-sonnet-4-5',
            effort: 'high',
            prompt: 'Implement the fix.',
            outputSchema: { type: 'object', properties: { summary: { type: 'string' } } }
          },
          handoff: [],
          steering: [],
          createdAt: now
        } as never
      )

      expect(brief.stepAttemptId).toBe(stepAttemptId)
      expect(brief.contextPack).toEqual({
        contextPackId,
        mode: 'implementation',
        contentMarkdown
      })
      expect(brief.prompt).toContain(contentMarkdown)
    })
  )
})
