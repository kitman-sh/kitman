import { defineKit, step } from '@kitman-sh/sdk/loop'
import left from '@fixture/left'
import right from '@fixture/right'
import * as Effect from 'effect/Effect'

export const green = step('green', { payload: {}, run: () => Effect.void })

export default defineKit({ extends: [left, right] })
