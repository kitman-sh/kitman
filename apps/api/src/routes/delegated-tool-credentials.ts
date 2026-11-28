import { KitmanAgentCapabilityNames } from '@kitman/core'
import { standard, standardResponse } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import type { RunEffect } from '../plugins/effect'
import { DelegatedToolCredentialService } from '../services/delegated-tool-credential.service'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type DelegatedToolCredentialRouteContext = {
  readonly actor: ActorContext
  readonly run: RunEffect<DelegatedToolCredentialService>
}

const parseRouteContext = createAuthenticatedRouteContextParser<DelegatedToolCredentialRouteContext>()

const CapabilityName = Schema.Literals(KitmanAgentCapabilityNames)

const DelegatedToolCredentialCreate = Schema.Struct({
  toolName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  publicKey: Schema.Record(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
    Schema.Union([
      Schema.String.check(Schema.isMaxLength(4000)),
      Schema.Boolean,
      Schema.Array(Schema.String.check(Schema.isMaxLength(4000)))
    ])
  ),
  capabilityNames: Schema.optionalKey(Schema.Array(CapabilityName).check(Schema.isMinLength(1)))
})

const DelegatedToolCredentialCreateResult = Schema.Struct({
  delegatedToolCredential: Schema.Struct({
    credentialId: Schema.String,
    hostId: Schema.String,
    status: Schema.Literal('active'),
    capabilityNames: Schema.Array(CapabilityName)
  })
})

export const DelegatedToolCredentialRoutes = new Elysia({ tags: ['AgentIdentities'] }).post(
  '/delegated-tool-credentials',
  ({ body, ...context }) => {
    const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
    const { actor, run } = parseRouteContext(actorCandidate, runCandidate)

    return run(
      Effect.flatMap(DelegatedToolCredentialService, service =>
        service.issue(actor, { ...body, capabilityNames: body.capabilityNames ?? KitmanAgentCapabilityNames })
      )
    )
  },
  {
    body: standard(DelegatedToolCredentialCreate),
    response: { 200: standardResponse(DelegatedToolCredentialCreateResult) }
  }
)
