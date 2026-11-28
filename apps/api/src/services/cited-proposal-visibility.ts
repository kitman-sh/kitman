import { CitedProposalAccess, type CitedSubject } from '@kitman/application'
import * as Effect from 'effect/Effect'
import type { ActorContext } from '../auth/actor-context'
import { NotFoundError } from '../http-error'
import { ForgeContentAccess } from './forge-content-access.service'

/** The cited proposals of the Workspace `actor` may not see: one cites a Transcript ForgeContentAccess keeps from them. */
export const hiddenFrom = (actor: ActorContext, workspaceId: string) =>
  Effect.gen(function* () {
    const forgeContent = yield* ForgeContentAccess

    return yield* (yield* CitedProposalAccess).hidden({
      workspaceId,
      readable: scope => forgeContent.readable(actor, { workspaceId, ...scope })
    })
  })

export const shownTo = <A extends { readonly id: string }>(
  actor: ActorContext,
  workspaceId: string,
  kind: CitedSubject['kind'],
  items: readonly A[]
) =>
  Effect.map(hiddenFrom(actor, workspaceId), hidden => {
    const ids = new Set(hidden.filter(subject => subject.kind === kind).map(subject => subject.id))

    return items.filter(item => !ids.has(item.id))
  })

/** Answers Not Found for a cited proposal `actor` may not see, as for one that does not exist. */
export const requireShown = (actor: ActorContext, workspaceId: string, subject: CitedSubject) =>
  Effect.flatMap(hiddenFrom(actor, workspaceId), hidden =>
    hidden.some(other => other.kind === subject.kind && other.id === subject.id)
      ? Effect.fail(new NotFoundError(subject.kind === 'memory' ? 'Memory not found' : 'Proposal not found'))
      : Effect.void
  )
