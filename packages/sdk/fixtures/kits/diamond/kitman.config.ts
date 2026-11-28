import { defineKit } from '@kitman-sh/sdk/loop'
import left from '@fixture/left'
import right from '@fixture/right'

export default defineKit({ extends: [left, right] })
