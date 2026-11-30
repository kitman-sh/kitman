import { defineKit } from '@kitman-sh/sdk/loop'
import { loops } from '@kitman-sh/software-engineering'

export const withFallbacks =
  // #region fallbacks
  defineKit({
    agents: {
      reviewer: {
        extends: 'reviewer',
        harness: 'claude',
        model: 'claude-opus-5-5',
        effort: 'high',
        fallbacks: [
          { harness: 'codex', model: 'gpt-5.5' },
          { harness: 'pi', effort: 'medium' }
        ]
      }
    }
  })
// #endregion

export const withTools = defineKit({
  // #region tools
  agents: {
    researcher: { tools: ['web'], skills: ['research'], instructions: { file: 'agents/researcher.md' } }
  },
  // #endregion
  // #region applies-to
  setup: {
    skills: [
      {
        name: 'effect-ts',
        policy: 'recommended',
        source: { kind: 'local_path', path: 'skills/effect-ts' },
        appliesTo: { dependencies: ['effect', '@effect/*'] }
      },
      {
        name: 'gitlab-ci-patterns',
        policy: 'recommended',
        source: { kind: 'local_path', path: 'skills/gitlab-ci-patterns' },
        appliesTo: { files: ['.gitlab-ci.yml'] }
      }
    ]
  }
  // #endregion
})

export const withSchedules =
  // #region schedules
  defineKit({
    loops: [loops.tidy],
    schedules: {
      nightly: {
        name: 'Nightly tidy',
        loop: 'tidy',
        input: { words: 'the API package' },
        rule: { frequency: 'daily', hour: 2, minute: 0 },
        timezone: 'Europe/Copenhagen',
        misfire: 'skip',
        overlap: 'skip'
      }
    }
  })
// #endregion
