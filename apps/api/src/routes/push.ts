import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { pushConfig, pushDevices, type KitmanDb } from '@kitman/application'
import { PushDevice, PushDeviceChange, PushDeviceInput, PushSettings } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { Elysia } from 'elysia'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { createAuthenticatedRouteContextParser, routeContextCandidates } from './route-context'

type PushRouteContext = { readonly actor: ActorContext; readonly run: RunEffect<KitmanDb> }

const parseContext = createAuthenticatedRouteContextParser<PushRouteContext>()

/** Runs `effect` for the signed-in person; only a person has devices. */
const forPerson = <A, E, HandlerContext extends object>(
  context: HandlerContext,
  effect: (userId: string) => Effect.Effect<A, E, KitmanDb>
) => {
  const { actor: actorCandidate, run: runCandidate } = routeContextCandidates(context)
  const { actor, run } = parseContext(actorCandidate, runCandidate)

  return run<A, E | ForbiddenError>(
    actor.actorType === 'human' ? effect(actor.userId) : Effect.fail(new ForbiddenError('Only a person has devices'))
  )
}

const DeviceParams = standard(Schema.Struct({ deviceId: Schema.String.check(Schema.isMinLength(1)) }))

const found = <A>(device: A | undefined) =>
  device === undefined ? Effect.fail(new NotFoundError('No such device')) : Effect.succeed(device)

export const PushRoutes = new Elysia({ prefix: '/me/push', tags: ['Me'] })
  .get(
    '/',
    context =>
      forPerson(context, userId =>
        Effect.gen(function* () {
          const config = yield* Effect.orDie(pushConfig)
          const devices = yield* pushDevices.list(userId)

          return {
            ...Option.match(config, { onNone: () => undefined, onSome: ({ keys }) => ({ publicKey: keys.publicKey }) }),
            devices
          }
        })
      ),
    {
      response: { 200: standardResponse(PushSettings) },
      detail: {
        description: 'Read your Web Push settings and registered devices, including each device’s `decisions` toggle.'
      }
    }
  )
  .put('/devices', ({ body, ...context }) => forPerson(context, userId => pushDevices.register(userId, body)), {
    body: standard(PushDeviceInput),
    response: { 200: standardResponse(PushDevice) },
    detail: { description: 'Register or take over a Web Push device subscription. `decisions` defaults to `true`.' }
  })
  .patch(
    '/devices/:deviceId',
    ({ params, body, ...context }) =>
      forPerson(context, userId => Effect.flatMap(pushDevices.change(userId, params.deviceId, body), found)),
    {
      params: DeviceParams,
      body: standard(PushDeviceChange),
      response: { 200: standardResponse(PushDevice) },
      detail: { description: 'Update a registered Web Push device’s `enabled` or `decisions` setting.' }
    }
  )
  .delete(
    '/devices/:deviceId',
    ({ params, ...context }) =>
      forPerson(context, userId =>
        Effect.flatMap(pushDevices.remove(userId, params.deviceId), removed =>
          removed ? Effect.succeed({ removed }) : Effect.fail(new NotFoundError('No such device'))
        )
      ),
    {
      params: DeviceParams,
      response: { 200: standardResponse(Schema.Struct({ removed: Schema.Boolean })) },
      detail: { description: 'Remove a registered Web Push device subscription.' }
    }
  )
