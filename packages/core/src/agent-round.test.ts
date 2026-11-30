import { describe, expect, it } from 'vitest'
import { agentRoundName, agentRoundOf, refusedRoundName, refusedRoundOf } from './agent-round'

describe('the journal name of an agent Step’s round', () => {
  it('is the Step’s own for the first and reads back as its Step and round', () => {
    expect(agentRoundName('green#2/fix', 1)).toBe('agent_work/green#2/fix')
    expect(agentRoundOf(agentRoundName('green#2/fix', 1))).toEqual({ step: 'green#2/fix', round: 1 })
    expect(agentRoundOf(agentRoundName('green#2/fix', 12))).toEqual({ step: 'green#2/fix', round: 12 })
  })

  it('is never a Step’s that an author named like a round', () => {
    expect(agentRoundName('plan', 2)).not.toBe(agentRoundName('plan#2', 1))
    expect(agentRoundOf(agentRoundName('plan#2', 1))).toEqual({ step: 'plan#2', round: 1 })
  })

  it('reads no other kind of Step', () => {
    for (const name of ['sync/plan', 'ask/plan', 'judgement/1', 'agent_work', refusedRoundName('agent_work/plan')])
      expect(agentRoundOf(name)).toBeUndefined()
  })

  it('names the Activity that records its Output refused', () => {
    expect(refusedRoundOf(refusedRoundName(agentRoundName('plan', 2)))).toBe(agentRoundName('plan', 2))
    expect(refusedRoundOf('agent_work/plan')).toBeUndefined()
  })
})
