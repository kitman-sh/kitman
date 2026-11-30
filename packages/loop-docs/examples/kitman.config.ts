// #region kit
import { defineKit } from '@kitman-sh/sdk/loop'
import engineering from '@kitman-sh/software-engineering'
import fix from './loops/fix'

export default defineKit({
  loops: [fix],
  agents: { 'careful-implementer': { extends: 'implementer', model: 'large' } },
  setup: {
    instructions: 'INSTRUCTIONS.md',
    skills: [
      { name: 'triage', policy: 'recommended', source: { kind: 'local_path', path: 'skills/triage' } },
      {
        name: 'research',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/acme/skills.git',
          ref: '<full commit SHA>',
          path: 'skills/research'
        }
      }
    ]
  },
  extends: [engineering]
})
// #endregion
