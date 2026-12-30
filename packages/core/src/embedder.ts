import { digestSha256 } from './crypto'

/** Canonical `Embedder space` identifier: sha256 of canonical `(model, revision, dimensions)`. */
export function embedderSpaceKey(space: {
  readonly model: string
  readonly revision: string
  readonly dimensions: number
}): string {
  return digestSha256(
    JSON.stringify({ model: space.model, revision: space.revision, dimensions: space.dimensions }),
    'hex'
  )
}
