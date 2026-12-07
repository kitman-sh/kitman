import { defineKit } from '@kitman-sh/sdk/loop'
import greet from './loops/greet'

export default defineKit({ loops: [greet] })
