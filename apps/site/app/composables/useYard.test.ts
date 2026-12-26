import { describe, expect, it } from 'vitest'
import { stepYard, stillYard, throwBall, type Catch, type Ground, type Yard } from './useYard'

const desktop: Ground = { width: 1440, size: 1 }

const phone: Ground = { width: 390, size: 150 / 230 }

/** Plays on until every ball is caught, or for `seconds`. */
const play = (start: Yard, ground: Ground, seconds: number) => {
  let yard = start
  const catches: Catch[] = []
  const frame = 1 / 60

  for (let time = 0; time < seconds && yard.balls.length > 0; time += frame) {
    const next = stepYard(yard, frame, ground)
    yard = next.yard
    catches.push(...next.catches)
  }

  return { yard, catches }
}

describe('playing fetch', () => {
  it.each([
    { name: 'a wide screen', ground: desktop },
    { name: 'a phone', ground: phone }
  ])('Kitman gets every ball on $name, wherever it is thrown', ({ ground }) => {
    for (let at = 0.03; at < 1; at += 0.06)
      for (const vx of [-260, -60, 60, 260]) {
        const start = throwBall(stillYard(ground.width * 0.3), { x: ground.width * at, y: 400, vx, vy: 330 })
        const { yard, catches } = play(start, ground, 12)

        expect(catches, `thrown from ${at.toFixed(2)} at ${vx}`).toHaveLength(1)
        expect(yard.mouthful).toBe(true)
      }
  })

  it('catches a ball thrown beside it in the air', () => {
    const start = throwBall(stillYard(600), { x: 720, y: 560, vx: 40, vy: 330 })

    expect(play(start, desktop, 12).catches).toEqual(['air'])
  })

  it('gets one that lies still, up to the very edges', () => {
    for (const ground of [desktop, phone])
      for (let x = 0; x <= ground.width; x += 30) {
        const start = throwBall(stillYard(ground.width / 2), { x, y: 0, vx: 0, vy: 0 })

        expect(play(start, ground, 12).catches, `lying at ${x} of ${ground.width}`).toHaveLength(1)
      }
  })

  it('knows a ball that bounced first', () => {
    const start = throwBall(stillYard(130), { x: 1390, y: 120, vx: 0, vy: 0 })

    expect(play(start, desktop, 12).catches).toEqual(['ground'])
  })

  it('goes on until it has them all', () => {
    const balls = [200, 500, 800, 1100, 1300].map(x => ({ x, y: 700, vx: 60, vy: 330 }))
    const start = balls.reduce(throwBall, stillYard(300))

    expect(play(start, desktop, 30).catches).toHaveLength(balls.length)
  })
})
