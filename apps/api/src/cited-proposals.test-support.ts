import { CitedProposalAccess, type CitedSubject } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { ForgeContentAccess } from './services/forge-content-access.service'

/** The services a read of cited proposals asks, hiding `subjects` from everyone. */
export const hiding = (subjects: readonly CitedSubject[] = []) =>
  Context.empty().pipe(
    Context.add(CitedProposalAccess, CitedProposalAccess.of({ hidden: () => Effect.succeed(subjects) })),
    Context.add(ForgeContentAccess, ForgeContentAccess.of({ readable: () => Effect.succeed(true) }))
  )
