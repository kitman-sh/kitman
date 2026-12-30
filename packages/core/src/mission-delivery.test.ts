import { describe, expect, it } from 'vitest'
import {
  branchSyncWords,
  deliveryState,
  missionBranchWords,
  releasePlanDeployWords,
  releasePlanShipWords,
  releasePlanTagWords
} from './mission-delivery'

describe('deliveryState', () => {
  it('reads a conflict before anything else', () => {
    expect(deliveryState({ mergeState: 'need_rebase', conflicts: true })).toBe('conflicted')
    expect(deliveryState({ mergeState: 'dirty' })).toBe('conflicted')
    expect(deliveryState({ mergeState: 'conflict' })).toBe('conflicted')
  })

  it('reads behind from GitHub and GitLab', () => {
    expect(deliveryState({ mergeState: 'behind' })).toBe('behind')
    expect(deliveryState({ mergeState: 'need_rebase' })).toBe('behind')
  })

  it('reads a branch the forge compared and found mergeable or waiting on review as level', () => {
    expect(deliveryState({ mergeState: 'clean' })).toBe('level')
    expect(deliveryState({ mergeState: 'mergeable' })).toBe('level')
    expect(deliveryState({ mergeState: 'blocked' })).toBe('level')
    expect(deliveryState({ mergeState: 'not_approved' })).toBe('level')
  })

  it('says unknown while the forge has not compared them, or Kitman recorded no comparison', () => {
    expect(deliveryState({})).toBe('unknown')
    expect(deliveryState({ mergeState: 'checking' })).toBe('unknown')
    expect(deliveryState({ mergeState: 'cannot_be_merged' })).toBe('unknown')
    // GitHub's merge state is recorded only once branch protection is complete; until then Kitman writes this.
    expect(deliveryState({ mergeState: 'protection_missing' })).toBe('unknown')
    expect(deliveryState({ mergeState: 'some_new_state' })).toBe('unknown')
  })
})

describe('branchSyncWords', () => {
  it('says whether a branch has its base’s work, and why not', () => {
    const sync = { branch: 'integration/inbox', baseBranch: 'main' }

    expect(branchSyncWords({ ...sync, state: 'level' })).toBe('has the recent work of main')
    expect(branchSyncWords({ ...sync, state: 'left', reason: 'src/a.ts conflicts' })).toBe(
      'waits for a person to merge main into it, as does work that starts from it: src/a.ts conflicts'
    )
  })
})

describe('release plan words', () => {
  it('names what it tags: the Input tag, else the Project version only under a scheme that reads it', () => {
    expect(releasePlanTagWords({ version: '0.15.0', candidate: false })).toBe('0.15.0')
    expect(releasePlanTagWords({ version: '0.15.0', candidate: false, scheme: 'mission-version' })).toBe('0.15.0')
    expect(releasePlanTagWords({ version: '0.15.0', candidate: true })).toBe('the next release candidate of 0.15.0')
    expect(releasePlanTagWords({ version: '0.15.0', candidate: false, tag: 'v9.9.9' })).toBe('v9.9.9')
    expect(releasePlanTagWords({ version: '0.15.0', candidate: false, scheme: 'calver' })).toBe(
      'the version the calver Version Scheme gives'
    )
    expect(releasePlanTagWords({ candidate: false })).toBe('the version the auto Version Scheme gives')
    expect(
      releasePlanTagWords({
        version: '0.15.0',
        candidate: false,
        continues: { runId: 'run-1', tag: '0.15.0', revision: 'abcdef0123456789' }
      })
    ).toBe('nothing new: 0.15.0, published at abcdef012345 by the Release that failed, is deployed again')
  })

  it('says whether it merges anything or ships what already merged', () => {
    const tasks = [{ id: 't1', key: 'PLT-1', title: 'One' }]

    expect(releasePlanShipWords({ tasks, branch: 'main' })).toBe(
      'Merges nothing; ships PLT-1, already merged into main'
    )
    expect(releasePlanShipWords({ tasks, branch: 'main', merges: 'cr-1' })).toBe(
      'Merges ChangeRequest cr-1 into main, then ships PLT-1'
    )
  })

  it('needs no delivery for a target branch that is the default branch', () => {
    expect(missionBranchWords({ targetBranch: 'main', branch: 'main', defaultBranch: 'main' })).toBe(
      'Its work merges into main, the default branch, so nothing needs to deliver it.'
    )
    expect(missionBranchWords({ targetBranch: 'release/1', branch: 'release/1', defaultBranch: 'main' })).toBe(
      'Its work merges into release/1; no open ChangeRequest delivers it into main.'
    )
  })

  it('names where it deploys', () => {
    expect(releasePlanDeployWords({ deployTarget: 'production' })).toBe('deploys to production')
    expect(releasePlanDeployWords({})).toBe('deploys nothing: its Input says deploy: false')
  })
})
