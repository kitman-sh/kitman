import * as Schema from 'effect/Schema'

/** The Review round a phase is, of the most its Loop runs. */
export const PhaseRounds = Schema.Struct({ round: Schema.Int, maxRounds: Schema.Int })

export type PhaseRounds = typeof PhaseRounds.Type

/** What the journal keeps when a Run enters a phase of its Loop (ADR-0118). */
export const PhaseEntered = Schema.Struct({ title: Schema.String, rounds: Schema.optionalKey(PhaseRounds) })

/** What the journal keeps when the Run leaves it. */
export const PhaseEnded = Schema.Struct({ ok: Schema.Boolean })

/** One time a Run was in a phase; without `ended`, it is there still or stopped there. */
export type RunPhase = typeof PhaseEntered.Type & {
  readonly name: string
  readonly enteredAt: string
  readonly ended?: { readonly at: string; readonly ok: boolean }
}

const enteredPrefix = 'phase/'

const endedPrefix = 'phase_end/'

/** The journal name of a phase's entry, `visit` being `Review`, then `Review#2`. */
export const phaseEntered = (visit: string) => `${enteredPrefix}${visit}`

export const phaseEnded = (visit: string) => `${endedPrefix}${visit}`

/** Whether this journal Activity marks a phase, so it is no Step of its own. */
export const isPhaseRecord = (activity: string) =>
  activity.startsWith(enteredPrefix) || activity.startsWith(endedPrefix)

export const isPhaseEnd = (activity: string) => activity.startsWith(endedPrefix)

const decodeEntered = Schema.decodeUnknownOption(PhaseEntered)

const decodeEnded = Schema.decodeUnknownOption(PhaseEnded)

type PhaseRecord = { readonly name: string; readonly at: string; readonly value: unknown }

/** The phases a Run was in, from its journal's phase records, in the order they are given. */
export const runPhasesOf = (records: readonly PhaseRecord[]): readonly RunPhase[] => {
  const ends = new Map(
    records.flatMap(({ name, at, value }) => {
      const ended = decodeEnded(value)

      return isPhaseEnd(name) && ended._tag === 'Some'
        ? [[name.slice(endedPrefix.length), { at, ok: ended.value.ok }] as const]
        : []
    })
  )

  return records.flatMap(({ name, at, value }) => {
    const entered = name.startsWith(enteredPrefix) ? decodeEntered(value) : undefined

    if (entered?._tag !== 'Some') return []
    const visit = name.slice(enteredPrefix.length)
    const ended = ends.get(visit)

    return [{ ...entered.value, name: visit, enteredAt: at, ...(ended === undefined ? undefined : { ended }) }]
  })
}
