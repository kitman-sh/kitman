import * as Schema from 'effect/Schema'

/** The open blockers a Task waits on; `hidden` counts those in Teams the reader cannot see. */
export const WaitingOn = Schema.Struct({ keys: Schema.Array(Schema.String), hidden: Schema.Int })

export type WaitingOn = typeof WaitingOn.Type

/** What a reader may see of a Task's open blockers. */
export const waitingOnFrom = (
  blockers: readonly { readonly key: string; readonly readable: boolean }[]
): WaitingOn => ({
  keys: blockers.flatMap(blocker => (blocker.readable ? [blocker.key] : [])),
  hidden: blockers.filter(blocker => !blocker.readable).length
})

/** The blockers in words: `KIT-158, KIT-159 and 1 Task you cannot see`. */
export const waitingOnWords = ({ keys, hidden }: WaitingOn) => {
  const unseen = hidden === 0 ? [] : [`${hidden} Task${hidden === 1 ? '' : 's'} you cannot see`]
  const named = [...keys, ...unseen]

  return named.length < 2 ? named.join('') : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
}
