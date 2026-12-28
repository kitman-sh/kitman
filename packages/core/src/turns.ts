/** Work on the main thread that stops between turns, so that whoever runs it can let other work go first. */
export type Turns<Result> = Generator<undefined, Result, undefined>

export const inOneGo = <Result>(work: Turns<Result>): Result => {
  let turn = work.next()

  while (turn.done !== true) turn = work.next()

  return turn.value
}
