import { scanDurableSurface, type DecisionThroughAgent } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { BadRequestError, HttpError } from '../http-error'
import type { ActorContext } from './actor-context'

/** Whose decision a call carries out, and the agent it was made through when they did not make it themselves. */
export type PersonDeciding = { readonly personId: string; readonly through?: DecisionThroughAgent }

type DelegatedAgent = Extract<ActorContext, { readonly actorType: 'delegated_agent' }>

/**
 * An agent the person signed in, calling from outside any Run. A Loop's or a PM's own calls act for a person too, but
 * hold no Agent Auth session; a Step's agent and a converse session hold a credential of their own (ADR-0088).
 */
export const isPersonsOwnAgent = (actor: ActorContext): actor is DelegatedAgent =>
  actor.actorType === 'delegated_agent' && actor.credentialType === 'agent_auth' && actor.inStep !== true

/** The person calling, themselves or through their own agent; none for a Step, a conversation or an autonomous agent. */
export const personCalling = (actor: ActorContext): string | undefined => {
  if (actor.actorType === 'human') return actor.converse === undefined ? actor.userId : undefined

  return isPersonsOwnAgent(actor) ? actor.delegatedByUserId : undefined
}

export const personsWordsMissing =
  'This is for the person to decide, and the call does not say that they did. If they decided it in this conversation, call again with `personsWords`: what they said, in their own words, such as "accept it for me". If they have not, ask them first.'

/**
 * The person whose decision this is: the one signed in, or the one whose own agent passes on what they said. Every
 * other agent gets `refusal`. Whether that person may decide it is still the caller's to check.
 */
export const personDeciding = (
  actor: ActorContext,
  personsWords: string | undefined,
  refusal: HttpError
): Effect.Effect<PersonDeciding, HttpError> => {
  if (actor.actorType === 'human') return Effect.succeed({ personId: actor.userId })

  if (!isPersonsOwnAgent(actor)) return Effect.fail(refusal)

  const words = personsWords?.trim() ?? ''

  if (words === '') return Effect.fail(new HttpError(403, 'persons_words_missing', personsWordsMissing))

  if (!scanDurableSurface(words, 'personsWords').clean)
    return Effect.fail(
      new BadRequestError('`personsWords` holds a secret or a credential, which Kitman does not keep; leave it out')
    )

  return Effect.succeed({
    personId: actor.delegatedByUserId,
    through: {
      personId: actor.delegatedByUserId,
      agentId: actor.actorId,
      agentName: actor.toolName,
      ...(actor.sessionId === undefined ? undefined : { sessionId: actor.sessionId }),
      words
    }
  })
}
