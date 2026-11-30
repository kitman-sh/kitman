const prefix = 'agent_work'

const named = new RegExp(`^${prefix}(?:#(\\d+))?/(.*)$`, 's')

const refused = 'output_invalid/'

/** The journal name of a round of an agent Step; no Step of an author's is journaled under a later round's. */
export const agentRoundName = (step: string, round: number) => `${round === 1 ? prefix : `${prefix}#${round}`}/${step}`

/** The Step and round that the journal name of an agent Step's round gives. */
export const agentRoundOf = (name: string) => {
  const [, round, step] = named.exec(name) ?? []

  return step === undefined ? undefined : { step, round: round === undefined ? 1 : Number(round) }
}

/** The journal Activity that records that the Output of the round named `roundName` failed its Step. */
export const refusedRoundName = (roundName: string) => `${refused}${roundName}`

export const refusedRoundOf = (activity: string) =>
  activity.startsWith(refused) ? activity.slice(refused.length) : undefined
