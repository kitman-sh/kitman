// Prints a new VAPID key pair for push notifications, as the environment variables the API and the worker read.
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { generateVapidKeys } from '../packages/application/src/web-push'
import { runScript } from './script'

runScript(
  Effect.gen(function* () {
    const keys = yield* generateVapidKeys

    yield* Console.log(`KITMAN_PUSH_VAPID_PUBLIC_KEY=${keys.publicKey}`)
    yield* Console.log(`KITMAN_PUSH_VAPID_PRIVATE_KEY=${keys.privateKey}`)
  })
)
