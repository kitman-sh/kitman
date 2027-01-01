import { describe, expect, it } from '@effect/vitest'
import * as Schema from 'effect/Schema'
import { embedderSpaceKey } from './embedder'
import {
  findForbiddenRunnerCapabilitiesPath,
  MaxEmbedderDimensions,
  RunnerCapabilities,
  RunnerEmbedderReport
} from './runner'

describe('embedderSpaceKey', () => {
  it('shares one space key across identical (model, revision, dimensions)', () => {
    const first = embedderSpaceKey({ model: 'text-embedding-3-small', revision: '2024-02-01', dimensions: 1536 })
    const second = embedderSpaceKey({ model: 'text-embedding-3-small', revision: '2024-02-01', dimensions: 1536 })

    expect(first).toBe(second)
    expect(first).toMatch(/^[a-f0-9]{64}$/u)
  })

  it('produces a different space key for a different revision or dimensions', () => {
    const base = embedderSpaceKey({ model: 'nomic-embed-text', revision: 'sha256:aaa', dimensions: 768 })
    const differentRevision = embedderSpaceKey({ model: 'nomic-embed-text', revision: 'sha256:bbb', dimensions: 768 })
    const differentDimensions = embedderSpaceKey({ model: 'nomic-embed-text', revision: 'sha256:aaa', dimensions: 512 })

    expect(differentRevision).not.toBe(base)
    expect(differentDimensions).not.toBe(base)
  })

  it('avoids delimiter collisions when model or revision contains colons', () => {
    const a = embedderSpaceKey({ model: 'a:b', revision: 'c', dimensions: 128 })
    const b = embedderSpaceKey({ model: 'a', revision: 'b:c', dimensions: 128 })

    expect(a).not.toBe(b)
  })
})

describe('RunnerCapabilities.embedders schema and safety guard', () => {
  it('accepts capabilities with no embedders field (older Runners)', () => {
    const decoded = Schema.decodeSync(RunnerCapabilities)({
      harnesses: ['claude'],
      configWriters: [],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true },
      secretProviderTypes: []
    })

    expect(decoded.embedders).toBeUndefined()
  })

  it('validates a reported embedder entry and passes the capabilities safety check', () => {
    const report = Schema.decodeSync(RunnerEmbedderReport)({
      spaceKey: embedderSpaceKey({ model: 'bge-small', revision: 'v1.5', dimensions: 384 }),
      model: 'bge-small',
      revision: 'v1.5',
      dimensions: 384,
      maxInputs: 64,
      route: { kind: 'runner_host', host: '127.0.0.1' },
      status: 'available'
    })

    expect(
      findForbiddenRunnerCapabilitiesPath({
        harnesses: ['claude'],
        configWriters: [],
        sandboxBackends: [],
        deliveryTools: [],
        bun: { available: true },
        secretProviderTypes: [],
        embedders: [report]
      })
    ).toBeUndefined()
  })

  it('keeps MaxEmbedderDimensions at the HNSW halfvec limit of 4000', () => {
    expect(MaxEmbedderDimensions).toBe(4000)
  })
})
