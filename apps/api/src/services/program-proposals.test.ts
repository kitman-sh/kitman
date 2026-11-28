import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { programProposals } from './program-proposals'
import type { ProposalCreateInput } from './proposal.service'

describe('programProposals', () => {
  // transcript-reads matches a waiting proposal's Team by this shape; host-effect.contract.test.ts seeds it.
  it.effect("files a Task proposal with no Team on the row and the Run's Team in its payload when it names none", () =>
    Effect.gen(function* () {
      const filed: ProposalCreateInput[] = []

      const propose = (_actor: ActorContext, input: ProposalCreateInput) =>
        Effect.sync(() => {
          filed.push(input)

          return { id: 'proposal-1' }
        })

      const proposing = programProposals({
        // SAFETY: test double; a Task proposal reads neither forge content nor Memories.
        forgeContent: {} as never,
        // SAFETY: as above.
        memories: {} as never,
        // SAFETY: test double; make calls only propose, and reads only the id it returns.
        proposals: { propose } as never
      })

      const made = yield* proposing.make({
        kind: 'task',
        title: 'Steady the Bun tests',
        description: 'They fail one run in three.',
        key: 'flaky-bun-tests',
        citations: []
      })({ id: 'run-1', workspaceId: 'workspace-1', teamId: 'team-kit', actsFor: 'user-1' }, () => Effect.void)

      expect(made).toEqual({ kind: 'proposal', id: 'proposal-1' })
      expect(filed[0]?.teamId).toBeUndefined()
      expect(filed[0]?.payload).toEqual({
        task: {
          title: 'Steady the Bun tests',
          description: 'They fail one run in three.',
          teamId: 'team-kit',
          finding_key: 'flaky-bun-tests'
        }
      })
    })
  )
})
