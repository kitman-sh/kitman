import { defineKit } from '@kitman-sh/sdk/loop'
import check from './loops/check'

export default defineKit({
  loops: [check],
  agents: { checker: { instructions: 'Check the work.' } },
  setup: {
    skills: [{ name: 'checking', policy: 'recommended', source: { kind: 'local_path', path: 'skills/checking' } }]
  }
})
