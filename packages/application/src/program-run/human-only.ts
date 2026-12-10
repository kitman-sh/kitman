/** What Kitman reads, when a Question opens, to hold it to a person alone. */
export type HumanOnlySignals = {
  /** The asker declared it human-only. */
  readonly declared?: boolean | undefined
  /** Answering it approves a verification. */
  readonly verification?: unknown
  /** Answering it approves a split of the Run's Task. */
  readonly split?: unknown
  /** The operations Kitman refused the asking Step attempt as needing a person or a wider grant. */
  readonly refusedOperations?: readonly string[] | undefined
}

/**
 * Whether only a person may answer a Question, set once by Kitman when it opens on either path, a program's `ask` or an
 * agent's: declared, an approval, or asked after Kitman refused its Step attempt an operation. The asker's wording plays
 * no part.
 */
export const humanOnlyClass = (signals: HumanOnlySignals) => {
  const refused = signals.refusedOperations ?? []
  const refusedOperation = refused.length === 0 ? undefined : refused.join(', ')

  return {
    humanOnly:
      signals.declared === true ||
      signals.verification !== undefined ||
      signals.split !== undefined ||
      refusedOperation !== undefined,
    ...(refusedOperation === undefined ? undefined : { refusedOperation })
  }
}
