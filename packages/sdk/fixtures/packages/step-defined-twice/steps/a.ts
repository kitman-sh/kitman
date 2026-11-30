import { step } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'

export const greena = step('green', { payload: {}, run: () => Effect.void })
