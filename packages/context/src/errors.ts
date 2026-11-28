import * as Data from 'effect/Data'

interface ContextPackTooLargeCounts {
  readonly chars: number
  readonly maxChars: number
  readonly kitCount: number
  readonly memoryCount: number
  readonly sessionCount: number
  readonly sessionUpdateCount: number
}

export class ContextPackTooLargeError extends Data.TaggedError('ContextPackTooLargeError')<{
  readonly counts: ContextPackTooLargeCounts
  readonly message: string
}> {}
