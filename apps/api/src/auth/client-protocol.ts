import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { HeldWorkProtocolVersions, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import type { ActorContext } from './actor-context'

/** A CLI or Runner refused for speaking an older client protocol, or none. */
export const outdatedClientProtocol = (sent: string | null | undefined) => {
  if (sent === String(RunnerRpcProtocolVersion)) return

  return {
    status: 426,
    code: 'client_protocol_outdated',
    message: `This Kitman speaks client protocol ${RunnerRpcProtocolVersion}, and the call sent ${
      sent == null ? 'none' : `protocol ${sent}`
    }. Install the Kitman CLI and Runner that speak protocol ${RunnerRpcProtocolVersion}.`
  } as const
}

/** The older client protocols whose Runner may finish the work it holds; tests substitute their own. */
export const HeldWorkProtocols = Context.Reference<readonly number[]>('kitman/api/HeldWorkProtocols', {
  defaultValue: () => HeldWorkProtocolVersions
})

/** Whether a Runner on outdated protocol `sent` may still finish the work it holds, though Kitman gives it no more. */
export const finishesHeldWork = (sent: string | null | undefined) =>
  Effect.map(HeldWorkProtocols, versions => sent != null && versions.map(String).includes(sent))

/** Whether the caller is the Kitman CLI or a Runner, the clients that must speak the current protocol. */
export const speaksClientProtocol = (actor: ActorContext, cliOauthClientId: string) =>
  (actor.actorType === 'agent' && actor.runnerId !== undefined) ||
  (actor.actorType === 'human' && actor.oauthClientId === cliOauthClientId)
