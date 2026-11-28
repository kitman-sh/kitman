import type {
  DiffLineAnnotation,
  FileDiffMetadata,
  FileDiffOptions,
  parseDiffFromFile,
  processFile
} from '@pierre/diffs'
import type { InjectionKey } from 'vue'

/** A diff line annotation carries the key of the review comment it shows. */
export type CommentAnnotation = DiffLineAnnotation<string>

/** The part of @pierre/diffs a diff file renders with. */
export type DiffRenderer = {
  readonly processFile: typeof processFile
  readonly parseDiffFromFile: typeof parseDiffFromFile
  readonly FileDiff: new (options: FileDiffOptions<string, undefined>) => {
    render(props: {
      readonly fileDiff: FileDiffMetadata
      readonly containerWrapper: HTMLElement
      readonly lineAnnotations?: CommentAnnotation[]
    }): void
    setOptions(options: FileDiffOptions<string, undefined>): void
    setLineAnnotations(lineAnnotations: CommentAnnotation[]): void
    setSelectedLines(range: null): void
    rerender(): void
    cleanUp(): void
  }
}

/** Loads @pierre/diffs only once a diff is shown, so pages without one never download it. */
export const loadDiffRenderer = (): Promise<DiffRenderer> => import('@pierre/diffs')

export const diffRendererKey: InjectionKey<() => Promise<DiffRenderer>> = Symbol('diff renderer')
