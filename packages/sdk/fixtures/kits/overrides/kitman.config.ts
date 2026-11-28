import { defineKit } from '@kitman-sh/sdk/loop'
import npmResearch from 'npm-research-kit'
import localResearch from '../local-research/kitman.config.ts'
import triage from './loops/triage'

export default defineKit({
  extends: [npmResearch, localResearch],
  loops: [triage],
  setup: {
    skills: [{ name: 'research', policy: 'recommended', source: { kind: 'local_path', path: 'skills/research' } }]
  }
})
