import { defineKit } from '@kitman-sh/sdk/loop'
import base from '@fixture/base'
import hello from './loops/hello'

export default defineKit({
  loops: [hello],
  agents: { writer: { extends: 'checker', instructions: 'Write it.' } },
  extends: [base]
})
