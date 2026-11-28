import { expect, test } from 'bun:test'
import { countInstructions } from './instructions'

const spin = (iterations: number) =>
  countInstructions(
    () =>
      Bun.spawn(['bun', '-e', `let x = 0; for (let i = 0; i < ${iterations}; i++) x += i; console.log(x)`], {
        stdout: 'ignore'
      }).exited
  ).then(counted => counted.instructions)

test('counts the instructions of the processes it spawns, so more work counts more', async () => {
  const small = await spin(1_000)
  const large = await spin(300_000_000)

  expect(small).toBeGreaterThan(0)
  expect(large - small).toBeGreaterThan(300_000_000)
})
