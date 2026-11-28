import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: {
    instructions: 'INSTRUCTIONS.md',
    skills: [
      {
        name: 'copywriting',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/coreyhaines31/marketingskills.git',
          ref: '820ad2c1c0ac4cc350158bd7912c753681a7d173',
          path: 'skills/copywriting'
        }
      },
      {
        name: 'marketing-psychology',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/coreyhaines31/marketingskills.git',
          ref: '820ad2c1c0ac4cc350158bd7912c753681a7d173',
          path: 'skills/marketing-psychology'
        }
      },
      {
        name: 'seo-audit',
        policy: 'recommended',
        source: {
          kind: 'git',
          url: 'https://github.com/coreyhaines31/marketingskills.git',
          ref: '820ad2c1c0ac4cc350158bd7912c753681a7d173',
          path: 'skills/seo-audit'
        }
      }
    ]
  }
})
