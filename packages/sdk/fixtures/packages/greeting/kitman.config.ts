import { defineKit } from '@kitman-sh/sdk/loop'
import greet from './loops/greet'

export default defineKit({
  loops: [greet],
  agents: {
    writer: {
      instructions: { file: 'agents/writer.md' },
      harness: 'codex',
      model: 'gpt-5',
      fallbacks: [{ harness: 'pi', effort: 'low' }, { harness: 'claude' }]
    },
    reviewer: { extends: 'writer', instructions: 'Review the greeting.' }
  },
  schedules: {
    morning: {
      name: 'Morning greeting',
      loop: 'greet',
      input: { name: 'Ada' },
      rule: { frequency: 'daily', hour: 8, minute: 0 },
      timezone: 'Europe/Copenhagen'
    }
  }
})
