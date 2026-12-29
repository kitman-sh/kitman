import * as Schema from 'effect/Schema'

export const personsWordsLimit = 1000

/** What the person said, as their own agent sends it with a decision they made in its conversation. */
export const PersonsWords = Schema.String.check(Schema.isMaxLength(personsWordsLimit)).annotate({
  description:
    'Required from an agent acting for the person who signed it in: what that person said in this conversation that decided this, in their own words, such as "accept it for me". Never write it for them: ask when they have not said it. A person signed in as themselves leaves it out.'
})

/** A request that carries nothing but the person's words. */
export const PersonsDecision = Schema.Struct({ personsWords: Schema.optionalKey(PersonsWords) })

export type PersonsDecision = (typeof PersonsDecision)['Type']

/** Names the agent's session on each request, so a decision made through it can be traced to its conversation. */
export const agentSessionHeader = 'x-kitman-agent-session'

/** A person's decision that their own agent carried out: whose, through which agent and session, and what they said. */
export type DecisionThroughAgent = {
  readonly personId: string
  readonly agentId: string
  readonly agentName: string
  /** None when the agent's client names no session. */
  readonly sessionId?: string
  readonly words: string
}

/** The audit log's columns for a decision made through an agent; `about` is what else its entry says. */
export const auditedThroughAgent = <About extends Readonly<Record<string, string>>>(
  { personId, agentId, agentName, sessionId, words }: DecisionThroughAgent,
  about: About
) => ({
  actorType: 'delegated_agent' as const,
  actorId: agentId,
  delegatedByUserId: personId,
  metadata: {
    ...about,
    agentName,
    ...(sessionId === undefined ? undefined : { agentSession: sessionId }),
    personsWords: words
  }
})
