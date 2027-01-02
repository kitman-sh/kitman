import { ClassifierModelInputs, type Classifier, type ResolvedProgramAgent, type RunnerModelsList } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  classifierAgentCandidates,
  classifierModelInputOptions,
  draftFromClassifier,
  emptyClassifierDraft,
  emptyClassifierModelStageDraft,
  evaluateClassifierToollessSupport,
  toClassifierCreatePayload,
  toClassifierUpdatePayload,
  validateClassifierDraft
} from './classifiers'

const baseClassifier: Classifier = {
  id: 'clf-1',
  owner: { workspaceId: 'ws-1' },
  name: 'area',
  description: 'Product area',
  cardinality: 'one',
  tags: [
    { name: 'frontend', description: 'Web UI' },
    { name: 'backend', description: 'API' }
  ],
  stages: [
    { kind: 'human' },
    {
      kind: 'model',
      mode: 'shadow',
      inputs: ['work.paths', 'task.title']
    }
  ],
  revision: 1,
  createdBy: 'user-1',
  createdAt: '2026-12-31T10:00:00.000Z'
}

const baseClassifierAgent: ResolvedProgramAgent = {
  id: 'classifier',
  layer: 'workspace',
  kit: 'software',
  harness: 'claude',
  model: 'claude-haiku-4-5',
  effort: 'low',
  fallbacks: [{ harness: 'pi', model: 'anthropic/claude-haiku-4-5' }],
  sources: {
    harness: { kind: 'layer', layer: 'workspace' },
    model: { kind: 'layer', layer: 'workspace' },
    effort: { kind: 'layer', layer: 'workspace' }
  }
}

describe('classifier model stage helpers (KIT-831)', () => {
  test('exposes only the closed ClassifierModelInputs list and marks diff excerpt as repository content', () => {
    expect(classifierModelInputOptions.map(option => option.value)).toEqual([...ClassifierModelInputs])

    const excerpt = classifierModelInputOptions.find(option => option.value === 'work.diff.excerpt')

    expect(excerpt?.disclosure.toLowerCase()).toContain('repository content')
  })

  test('new model stage starts in shadow mode and serializes inputs in canonical order', () => {
    const draft = emptyClassifierDraft()

    draft.name = 'area'
    draft.description = 'Product area'
    draft.tags = [{ key: 't1', name: 'frontend', description: 'Web UI' }]
    draft.modelStage = emptyClassifierModelStageDraft()

    expect(draft.modelStage.mode).toBe('shadow')
    expect(draft.modelStage.inputs).toEqual([])
    expect(draft.modelStage.agreementErrorRate).toBe('0.05')
    expect(validateClassifierDraft(draft, { requireName: true }).modelStage).toBe(
      'Select at least one input for the model stage.'
    )

    draft.modelStage.inputs = ['work.diff.excerpt', 'task.title', 'task.title']
    expect(validateClassifierDraft(draft, { requireName: true })).toEqual({})

    expect(toClassifierCreatePayload(draft).stages).toEqual([
      { kind: 'human' },
      { kind: 'model', mode: 'shadow', inputs: ['task.title', 'work.diff.excerpt'], agreementErrorRate: 0.05 }
    ])
  })

  test('round-trips model stage through draftFromClassifier and toClassifierUpdatePayload', () => {
    const draft = draftFromClassifier(baseClassifier)

    expect(draft.modelStage).toEqual({
      mode: 'shadow',
      inputs: ['task.title', 'work.paths'],
      agreementErrorRate: ''
    })

    draft.modelStage = { mode: 'live', inputs: ['work.paths', 'task.description'] }

    expect(toClassifierUpdatePayload(draft).stages).toEqual([
      { kind: 'human' },
      { kind: 'model', mode: 'live', inputs: ['task.description', 'work.paths'] }
    ])
  })

  test('validates and serializes agreementErrorRate on shadow model stages (KIT-843)', () => {
    const draft = emptyClassifierDraft()

    draft.name = 'area'
    draft.description = 'Product area'
    draft.tags = [{ key: 't1', name: 'frontend', description: 'Web UI' }]
    draft.modelStage = { mode: 'shadow', inputs: ['task.title'], agreementErrorRate: '0' }
    expect(validateClassifierDraft(draft, { requireName: true }).modelStage).toContain('strictly between 0 and 1')

    draft.modelStage.agreementErrorRate = '1'
    expect(validateClassifierDraft(draft, { requireName: true }).modelStage).toContain('strictly between 0 and 1')

    draft.modelStage.agreementErrorRate = '0.1'
    expect(validateClassifierDraft(draft, { requireName: true })).toEqual({})
    expect(toClassifierCreatePayload(draft).stages).toEqual([
      { kind: 'human' },
      { kind: 'model', mode: 'shadow', inputs: ['task.title'], agreementErrorRate: 0.1 }
    ])

    // Hidden agreementErrorRate is ignored in live mode so an invalid or stale shadow value never blocks submit
    draft.modelStage = { mode: 'live', inputs: ['task.title'], agreementErrorRate: '0' }
    expect(validateClassifierDraft(draft, { requireName: true })).toEqual({})
    expect(toClassifierCreatePayload(draft).stages).toEqual([
      { kind: 'human' },
      { kind: 'model', mode: 'live', inputs: ['task.title'] }
    ])

    draft.modelStage = { mode: 'live', inputs: ['task.title'], agreementErrorRate: '0.1' }
    expect(toClassifierCreatePayload(draft).stages).toEqual([
      { kind: 'human' },
      { kind: 'model', mode: 'live', inputs: ['task.title'] }
    ])
  })

  test('evaluateClassifierToollessSupport checks toollessRunners, model offerings, unknown lists, and fallbacks', () => {
    expect(classifierAgentCandidates(baseClassifierAgent)).toEqual([
      { harness: 'claude', model: 'claude-haiku-4-5', effort: 'low', isFallback: false },
      { harness: 'pi', model: 'anthropic/claude-haiku-4-5', isFallback: true }
    ])

    const readyList: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'claude',
          models: [
            {
              id: 'claude-haiku-4-5',
              runners: [{ runnerId: 'r-1', name: 'build-box' }]
            }
          ],
          unknownOn: [],
          toollessRunners: [{ runnerId: 'r-1', name: 'build-box' }]
        },
        {
          harness: 'pi',
          models: [],
          unknownOn: [{ runnerId: 'r-2', name: 'edge-box' }],
          toollessRunners: [{ runnerId: 'r-2', name: 'edge-box' }]
        }
      ]
    }

    const ready = evaluateClassifierToollessSupport(baseClassifierAgent, readyList)

    expect(ready.canRunToolless).toBe(true)
    expect(ready.eligibleRunners).toEqual([
      { runnerId: 'r-1', name: 'build-box' },
      { runnerId: 'r-2', name: 'edge-box' }
    ])
    expect(ready.candidates[0]?.canRunToolless).toBe(true)
    expect(ready.candidates[1]?.canRunToolless).toBe(true)

    const fallbackOnlyList: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'claude',
          models: [
            {
              id: 'claude-sonnet-4',
              runners: [{ runnerId: 'r-1', name: 'build-box' }]
            }
          ],
          unknownOn: [],
          toollessRunners: [{ runnerId: 'r-1', name: 'build-box' }]
        },
        {
          harness: 'pi',
          models: [
            {
              id: 'anthropic/claude-haiku-4-5',
              runners: [{ runnerId: 'r-2', name: 'edge-box' }]
            }
          ],
          unknownOn: [],
          toollessRunners: [{ runnerId: 'r-2', name: 'edge-box' }]
        }
      ]
    }

    const fallbackOnly = evaluateClassifierToollessSupport(baseClassifierAgent, fallbackOnlyList)

    expect(fallbackOnly.canRunToolless).toBe(true)
    expect(fallbackOnly.candidates[0]).toMatchObject({ canRunToolless: false, reason: 'model_not_offered' })
    expect(fallbackOnly.candidates[1]).toMatchObject({
      canRunToolless: true,
      runners: [{ runnerId: 'r-2', name: 'edge-box' }]
    })

    const noneCapableList: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'claude',
          models: [
            {
              id: 'claude-haiku-4-5',
              runners: [{ runnerId: 'r-1', name: 'build-box' }]
            }
          ],
          unknownOn: [],
          toollessRunners: []
        }
      ]
    }

    const noneCapable = evaluateClassifierToollessSupport(baseClassifierAgent, noneCapableList)

    expect(noneCapable.canRunToolless).toBe(false)
    expect(noneCapable.eligibleRunners).toEqual([])
    expect(noneCapable.candidates[0]).toMatchObject({ canRunToolless: false, reason: 'no_toolless_runner' })
    expect(noneCapable.candidates[1]).toMatchObject({ canRunToolless: false, reason: 'no_toolless_runner' })
  })

  test('evaluateClassifierToollessSupport handles a candidate with no explicit harness', () => {
    const anyHarnessAgent: ResolvedProgramAgent = {
      id: 'classifier',
      layer: 'workspace',
      kit: 'software',
      sources: {}
    }

    const list: RunnerModelsList = {
      workspaceId: 'ws-1',
      harnesses: [
        {
          harness: 'pi',
          models: [],
          unknownOn: [{ runnerId: 'r-2', name: 'edge-box' }],
          toollessRunners: [{ runnerId: 'r-2', name: 'edge-box' }]
        }
      ]
    }

    const result = evaluateClassifierToollessSupport(anyHarnessAgent, list)

    expect(result.canRunToolless).toBe(true)
    expect(result.eligibleRunners).toEqual([{ runnerId: 'r-2', name: 'edge-box' }])
  })
})
