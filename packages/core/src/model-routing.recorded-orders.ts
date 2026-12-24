import type { RoutingRole } from './model-routing'

/** The orders the roles ADR-0122 leaves alone had before it, by posture and effort. Do not regenerate. */
export const recordedOrders: readonly {
  readonly role: RoutingRole
  readonly order: string
  readonly settings: readonly string[]
  readonly domains: readonly string[]
}[] = [
  {
    role: 'investigator',
    order: 'neon astra astraPi opus opus55 sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['frontend', 'design', 'backend', 'devops', 'performance', 'general']
  },
  {
    role: 'investigator',
    order: 'sonnet deepseek haiku neon astra astraPi opus opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['frontend', 'design', 'performance', 'general']
  },
  {
    role: 'investigator',
    order: 'sonnet deepseek haiku neon astra astraPi opus opus55',
    settings: ['budget/low'],
    domains: ['frontend', 'design']
  },
  {
    role: 'investigator',
    order: 'deepseek sonnet haiku neon astra astraPi opus opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['backend', 'devops']
  },
  {
    role: 'investigator',
    order: 'deepseek haiku sonnet neon astra astraPi opus opus55',
    settings: ['budget/low'],
    domains: ['backend', 'devops', 'performance', 'general']
  },
  {
    role: 'researcher',
    order: 'neon opus opus55 astra astraPi sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['frontend', 'design', 'general']
  },
  {
    role: 'researcher',
    order: 'neon astra astraPi opus opus55 sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['backend']
  },
  {
    role: 'researcher',
    order: 'neon opus astra astraPi opus55 sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['devops', 'performance']
  },
  {
    role: 'researcher',
    order: 'sonnet deepseek haiku neon opus opus55 astra astraPi',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['frontend', 'design', 'general']
  },
  {
    role: 'researcher',
    order: 'sonnet deepseek haiku neon opus opus55 astra astraPi',
    settings: ['budget/low'],
    domains: ['frontend', 'design']
  },
  {
    role: 'researcher',
    order: 'deepseek sonnet haiku neon astra astraPi opus opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['backend']
  },
  {
    role: 'researcher',
    order: 'deepseek sonnet haiku neon opus astra astraPi opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['devops']
  },
  {
    role: 'researcher',
    order: 'sonnet deepseek haiku neon opus astra astraPi opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['performance']
  },
  {
    role: 'researcher',
    order: 'deepseek haiku sonnet neon astra astraPi opus opus55',
    settings: ['budget/low'],
    domains: ['backend']
  },
  {
    role: 'researcher',
    order: 'deepseek haiku sonnet neon opus astra astraPi opus55',
    settings: ['budget/low'],
    domains: ['devops', 'performance']
  },
  {
    role: 'researcher',
    order: 'deepseek haiku sonnet neon opus opus55 astra astraPi',
    settings: ['budget/low'],
    domains: ['general']
  },
  {
    role: 'writer',
    order: 'opus opus55 sonnet neon astra astraPi haiku deepseek',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['frontend', 'design']
  },
  {
    role: 'writer',
    order: 'opus neon astra astraPi opus55 sonnet haiku deepseek',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['backend', 'devops', 'performance']
  },
  {
    role: 'writer',
    order: 'opus opus55 neon astra astraPi sonnet haiku deepseek',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['general']
  },
  {
    role: 'writer',
    order: 'sonnet haiku deepseek opus opus55 neon astra astraPi',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['frontend', 'design', 'general']
  },
  {
    role: 'writer',
    order: 'sonnet haiku deepseek opus opus55 neon astra astraPi',
    settings: ['budget/low'],
    domains: ['frontend', 'design']
  },
  {
    role: 'writer',
    order: 'sonnet haiku deepseek opus neon astra astraPi opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['backend', 'devops', 'performance']
  },
  {
    role: 'writer',
    order: 'haiku deepseek sonnet opus neon astra astraPi opus55',
    settings: ['budget/low'],
    domains: ['backend', 'devops']
  },
  {
    role: 'writer',
    order: 'haiku sonnet deepseek opus neon astra astraPi opus55',
    settings: ['budget/low'],
    domains: ['performance']
  },
  {
    role: 'writer',
    order: 'haiku sonnet deepseek opus opus55 neon astra astraPi',
    settings: ['budget/low'],
    domains: ['general']
  },
  {
    role: 'judge',
    order: 'neon astra astraPi opus opus55 sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['frontend', 'design', 'backend', 'devops', 'performance', 'general']
  },
  {
    role: 'judge',
    order: 'sonnet deepseek haiku neon astra astraPi opus opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['frontend', 'design', 'performance', 'general']
  },
  {
    role: 'judge',
    order: 'sonnet deepseek haiku neon astra astraPi opus opus55',
    settings: ['budget/low'],
    domains: ['frontend', 'design']
  },
  {
    role: 'judge',
    order: 'deepseek sonnet haiku neon astra astraPi opus opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['backend', 'devops']
  },
  {
    role: 'judge',
    order: 'deepseek haiku sonnet neon astra astraPi opus opus55',
    settings: ['budget/low'],
    domains: ['backend', 'devops', 'performance', 'general']
  },
  {
    role: 'general',
    order: 'opus opus55 neon astra astraPi sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['frontend', 'design', 'general']
  },
  {
    role: 'general',
    order: 'neon astra astraPi opus opus55 sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['backend']
  },
  {
    role: 'general',
    order: 'neon opus astra astraPi opus55 sonnet deepseek haiku',
    settings: [
      'best/none',
      'best/low',
      'best/medium',
      'best/high',
      'best/xhigh',
      'balanced/none',
      'balanced/medium',
      'balanced/high',
      'balanced/xhigh',
      'budget/high',
      'budget/xhigh'
    ],
    domains: ['devops', 'performance']
  },
  {
    role: 'general',
    order: 'sonnet deepseek haiku opus opus55 neon astra astraPi',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['frontend', 'design', 'general']
  },
  {
    role: 'general',
    order: 'sonnet deepseek haiku opus opus55 neon astra astraPi',
    settings: ['budget/low'],
    domains: ['frontend', 'design']
  },
  {
    role: 'general',
    order: 'deepseek sonnet haiku neon astra astraPi opus opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['backend']
  },
  {
    role: 'general',
    order: 'deepseek sonnet haiku neon opus astra astraPi opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['devops']
  },
  {
    role: 'general',
    order: 'sonnet deepseek haiku neon opus astra astraPi opus55',
    settings: ['balanced/low', 'budget/none', 'budget/medium'],
    domains: ['performance']
  },
  {
    role: 'general',
    order: 'deepseek haiku sonnet neon astra astraPi opus opus55',
    settings: ['budget/low'],
    domains: ['backend']
  },
  {
    role: 'general',
    order: 'deepseek haiku sonnet neon opus astra astraPi opus55',
    settings: ['budget/low'],
    domains: ['devops', 'performance']
  },
  {
    role: 'general',
    order: 'deepseek haiku sonnet opus opus55 neon astra astraPi',
    settings: ['budget/low'],
    domains: ['general']
  }
]
