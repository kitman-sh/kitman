import * as Context from 'effect/Context'
import type * as Effect from 'effect/Effect'
import type { TasteMemoryDraft, TasteMemoryProposalResult } from './program-run/decision-write-back'

/** Proposes a Taste Memory (never auto-approving) after a taste overturn commits. */
export interface TasteMemoryProposerValue {
  readonly propose: (draft: TasteMemoryDraft) => Effect.Effect<TasteMemoryProposalResult, Error>
}

export class TasteMemoryProposer extends Context.Service<TasteMemoryProposer, TasteMemoryProposerValue>()(
  'TasteMemoryProposer'
) {}
