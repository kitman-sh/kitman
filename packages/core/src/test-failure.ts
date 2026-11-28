import * as Data from 'effect/Data'

/** Tagged failure for test doubles and simulated faults. */
export class TestFailure extends Data.TaggedError('TestFailure')<{ readonly message: string }> {}
