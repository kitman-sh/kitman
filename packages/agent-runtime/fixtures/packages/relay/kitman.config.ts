import { defineKit } from '@kitman-sh/sdk/loop'
import prober from './loops/prober'
import reader from './loops/reader'
import relay from './loops/relay'

export default defineKit({ loops: [relay, reader, prober], agents: { writer: { instructions: 'Write the text.' } } })
