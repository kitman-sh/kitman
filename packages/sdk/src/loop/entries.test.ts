import { describe, expect, it } from '@effect/vitest'
import * as authoring from '@kitman-sh/sdk/loop'
import * as engine from '@kitman-sh/sdk/loop/internal'

const engineValues = [
  'captureDeferred',
  'captureVariants',
  'effectUnconfirmed',
  'FirstBranches',
  'FirstEntry',
  'LoopHost',
  'LoopRun',
  'LoopRunContext',
  'ScriptedToLose',
  'TakenClaim',
  'agentDeferredNamed',
  'agentWorkAs',
  'agentWorkDeferred',
  'answerDeferred',
  'childDeferred',
  'claimDeferred',
  'claimEndDeferred',
  'commandDeferred',
  'changedSurfacesDeferred',
  'deletedFilesDeferred',
  'compareDeferred',
  'definedSteps',
  'deployDeferred',
  'eventDeferred',
  'executeLoop',
  'firstDeferred',
  'forgetOne',
  'holdingTheRun',
  'hostStepImplementations',
  'hostSteps',
  'keepingKept',
  'launch',
  'letGoDeferred',
  'lettingGoLost',
  'loopWorkflow',
  'measureDeferred',
  'namedActivity',
  'noteInBranches',
  'outsideVisits',
  'partialRunContext',
  'profileChangeDeferred',
  'releaseBuildDeferred',
  'resolveDeferred',
  'scopedClaims',
  'stepDefinedTwice',
  'stepManifests',
  'surfacesDeferred',
  'syncDeferred',
  'takeStep',
  'verifyDeferred',
  'versionsDeferred',
  'visiting',
  'ActivityNamed'
]

describe('the loop entries', () => {
  it('give authors no engine internal', () => {
    expect(engineValues.filter(name => name in authoring)).toEqual([])
  })

  it('give the engine its internals from the internal entry', () => {
    expect(engineValues.filter(name => !(name in engine))).toEqual([])
  })

  it('still give authors what they write a Loop, Step, Kit or test with', () => {
    expect(
      [
        'defineKit',
        'defineLoop',
        'step',
        'agent',
        'verify',
        'ask',
        'call',
        'testLoop',
        'scriptedFailure',
        'first',
        'command',
        'compare',
        'surfaces',
        'changedSurfaces',
        'deletedFiles',
        'capture',
        'captureBaseline',
        'surface',
        'profileChange',
        'releaseBuild',
        'versions',
        'claim',
        'letGo',
        'runContext',
        'approveChangeRequest',
        'stepName'
      ].filter(name => !(name in authoring))
    ).toEqual([])
  })
})
