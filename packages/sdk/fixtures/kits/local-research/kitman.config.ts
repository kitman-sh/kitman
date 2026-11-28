import { defineKit } from '@kitman-sh/sdk/loop'
import triage from './loops/triage'

export default defineKit({
  loops: [triage],
  setup: {
    skills: [{ name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }]
  }
})
