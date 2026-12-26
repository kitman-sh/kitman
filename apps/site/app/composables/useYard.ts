import type { ShallowRef } from 'vue'

export type Ball = {
  readonly x: number
  readonly y: number
  /** Speed to the right and up, in px a second. */
  readonly vx: number
  readonly vy: number
  /** Seconds since it was thrown. */
  readonly age: number
  readonly bounces: number
}

export type Yard = {
  readonly balls: readonly Ball[]
  /** Kitman: where its feet are, how fast it goes, and which way it looks. */
  readonly x: number
  readonly y: number
  readonly vx: number
  readonly vy: number
  readonly flip: 1 | -1
  /** How far it is into its stride. */
  readonly stride: number
  readonly squash: number
  readonly mouthful: boolean
  /** Counts down from 1 after a catch. */
  readonly joy: number
}

/** The ground Kitman runs on, and its size against the 230 px it was drawn for. */
export type Ground = { readonly width: number; readonly size: number }

export type Catch = 'air' | 'ground'

export const gravity = 1900

const radius = 23

/** Its mouth: this far in front of its feet, and this high. */
const mouth = { ahead: 74, up: 76 } as const

/** How far from its mouth it still gets a ball: down to one that lies in the grass. */
const snap = 60

const leap = 640

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

export const stillYard = (x: number): Yard => ({
  balls: [],
  x,
  y: 0,
  vx: 0,
  vy: 0,
  flip: 1,
  stride: 0,
  squash: 0,
  mouthful: false,
  joy: 0
})

export const throwBall = (yard: Yard, ball: Pick<Ball, 'x' | 'y' | 'vx' | 'vy'>): Yard => ({
  ...yard,
  mouthful: false,
  balls: [...yard.balls, { ...ball, age: 0, bounces: 0 }]
})

const roll = (ball: Ball, dt: number, { width, size }: Ground): Ball => {
  const edge = radius * size
  const vy = ball.vy - gravity * dt
  const x = ball.x + ball.vx * dt
  const y = ball.y + vy * dt
  const lands = y < edge
  const turns = x < edge || x > width - edge

  return {
    x: clamp(x, edge, width - edge),
    y: Math.max(y, edge),
    vx: ball.vx * (turns ? -0.8 : 1) * (lands ? 0.82 : 1),
    vy: lands ? (Math.abs(vy) > 90 ? -vy * 0.66 : 0) : vy,
    age: ball.age + dt,
    bounces: ball.bounces + (lands && Math.abs(vy) > 90 ? 1 : 0)
  }
}

/** Where a ball comes down to the height of Kitman's mouth. */
const landing = (ball: Ball, { width, size }: Ground) => {
  const drop = ball.y - mouth.up * size
  const time = drop > 0 ? (ball.vy + Math.sqrt(ball.vy ** 2 + 2 * gravity * drop)) / gravity : 0
  const x = ball.x + ball.vx * time
  const edge = radius * size

  if (x < edge) return 2 * edge - x

  return x > width - edge ? 2 * (width - edge) - x : x
}

/** What the yard is `dt` seconds later, and the balls Kitman caught meanwhile. */
export const stepYard = (yard: Yard, dt: number, ground: Ground) => {
  const { size, width } = ground
  const balls = yard.balls.map(ball => roll(ball, dt, ground))
  // It goes for the ball that has been out longest.
  const [first] = balls
  const goal = first === undefined ? undefined : landing(first, ground)
  const flip = goal === undefined || Math.abs(goal - yard.x) <= 40 * size ? yard.flip : goal > yard.x ? 1 : -1
  const half = 120 * size

  const wanted =
    goal === undefined
      ? 0
      : clamp((clamp(goal - flip * mouth.ahead * size, half, width - half) - yard.x) * 7, -980 * size, 980 * size)

  const vx = yard.vx + (wanted - yard.vx) * (1 - Math.exp(-11 * dt))
  const x = yard.x + vx * dt
  const reach = { x: x + flip * mouth.ahead * size, y: yard.y + mouth.up * size }

  const leaps =
    first !== undefined &&
    yard.y === 0 &&
    first.vy < 0 &&
    Math.abs(first.x - reach.x) < 70 * size &&
    first.y > 150 * size &&
    first.y < 330 * size

  const speed = leaps ? leap * Math.sqrt(size) : yard.vy
  const vy = speed !== 0 || yard.y > 0 ? speed - gravity * dt : 0
  const y = Math.max(0, yard.y + vy * dt)
  const landed = yard.y > 0 && y === 0

  const caught = (ball: Ball) => ball.age > 0.22 && Math.hypot(ball.x - reach.x, ball.y - reach.y) < snap * size

  const catches = balls.flatMap((ball): readonly Catch[] =>
    caught(ball) ? [ball.bounces === 0 ? 'air' : 'ground'] : []
  )

  const next: Yard = {
    balls: balls.filter(ball => !caught(ball)),
    x,
    y,
    vx,
    vy: landed ? 0 : vy,
    flip,
    stride: yard.stride + (Math.abs(vx) * dt) / (105 * size),
    squash: leaps ? -0.12 : landed ? 0.16 : yard.squash * Math.exp(-9 * dt),
    mouthful: catches.length > 0 || yard.mouthful,
    joy: catches.length > 0 ? 1 : Math.max(0, yard.joy - dt * 1.1)
  }

  return { yard: next, catches }
}

type Elements = {
  readonly stage: Readonly<ShallowRef<HTMLElement | null>>
  readonly dog: Readonly<ShallowRef<HTMLElement | null>>
}

/** Playing fetch in the yard behind a page that isn't there. */
export function useYard(elements: Elements) {
  const balls = shallowRef<readonly Ball[]>([])

  const fetched = ref(0)

  /** Balls caught in a row before they bounced. */
  const streak = ref(0)

  const best = ref(0)

  let yard = stillYard(0)
  let ear = 0
  let earSpeed = 0
  let lastHeight = 0
  let last = 0
  let frame = 0
  let alive = false
  let played = false
  let first: number | undefined
  let motion: MediaQueryList | undefined

  const still = () => motion?.matches === true

  const ground = (): Ground => ({
    width: elements.stage.value?.offsetWidth ?? 1440,
    size: (elements.dog.value?.offsetWidth ?? 230) / 230
  })

  const draw = (now: number) => {
    const dog = elements.dog.value

    if (dog === null) return
    const moves = still() ? 0 : 1
    const { size } = ground()
    const run = Math.min(1, Math.abs(yard.vx) / (420 * size)) * moves
    const [swing, lean] = [Math.sin(yard.stride * Math.PI), Math.cos(yard.stride * Math.PI)]
    const cheer = Math.abs(Math.sin(yard.joy * Math.PI * 3)) * yard.joy * 34 * moves
    const height = yard.y + (Math.abs(swing) * run * 30 + cheer) * size

    // Its ear hangs on a spring, so it flies up when Kitman comes down.
    const pull = clamp(((lastHeight - height) / size) * 7 + run * 16, -9, 64)
    earSpeed = (earSpeed + (pull - ear) * 0.16) * 0.78
    ear += earSpeed
    lastHeight = height

    const part = (name: string, transform: string) =>
      dog.querySelector<SVGElement>(`.dog-${name}`)?.style.setProperty('transform', transform)

    dog.style.transform = `translate(${yard.x}px, ${-height}px) scaleX(${yard.flip})`
    part('body', `rotate(${lean * run * -7 + (yard.y > 0 ? -9 : 0)}deg) scale(${1 + yard.squash}, ${1 - yard.squash})`)
    part('tail', `rotate(${Math.sin(now / (yard.joy > 0 ? 46 : 130)) * 12 * moves + run * 8}deg)`)
    part('leg', `rotate(${swing * run * 26}deg)`)
    part('ear', `rotate(${ear * moves}deg)`)
    part('eye', `scaleY(${moves === 1 && now % 3900 > 3770 ? 0.08 : 1})`)
    dog.dataset.mouthful = String(yard.mouthful)
  }

  const count = (catches: readonly Catch[]) => {
    if (!played) return

    for (const caught of catches) {
      fetched.value += 1
      streak.value = caught === 'air' ? streak.value + 1 : 0
      best.value = Math.max(best.value, streak.value)

      // Every tenth fetch, it rains balls.
      if (fetched.value % 10 === 0) rain()
    }
  }

  const tick = (now: number) => {
    if (!alive) return
    const dt = Math.min(0.03, (now - last) / 1000)
    last = now
    const next = stepYard(yard, dt, ground())
    yard = next.yard
    balls.value = yard.balls
    count(next.catches)
    draw(now)
    frame = requestAnimationFrame(tick)
  }

  const launch = (x: number, y: number, vx: number) => {
    const { width, size } = ground()
    const edge = 40 * size
    yard = throwBall(yard, { x: clamp(x, edge, width - edge), y, vx: vx * size, vy: 330 * Math.sqrt(size) })
  }

  const rain = () => {
    const { width } = ground()
    const height = elements.stage.value?.offsetHeight ?? 900

    for (const nth of [0, 1, 2, 3, 4])
      launch(width * (0.14 + 0.18 * nth), height + nth * 130, 120 * (Math.random() - 0.5))
  }

  /** Throws a ball from `x`, `y` px over the grass. */
  const toss = (x: number, y: number) => {
    played = true
    window.clearTimeout(first)

    if (still()) {
      // Nothing flies: Kitman is simply there with the ball.
      const { width, size } = ground()
      yard = { ...stillYard(clamp(x, 130 * size, width - 130 * size)), mouthful: true, flip: yard.x > x ? -1 : 1 }
      fetched.value += 1
      draw(0)

      return
    }

    launch(x, y, (x < yard.x ? -1 : 1) * (60 + 200 * Math.random()))
  }

  const restart = () => {
    cancelAnimationFrame(frame)

    if (still()) {
      yard = stillYard(yard.x)
      balls.value = []
      draw(0)
    } else {
      last = performance.now()
      frame = requestAnimationFrame(tick)
    }
  }

  onMounted(() => {
    alive = true
    motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    motion.addEventListener('change', restart)
    const { width, size } = ground()
    yard = stillYard(Math.max(130 * size, width * 0.21))
    restart()

    // One to show how it goes.
    if (!still()) first = window.setTimeout(() => launch(width * 0.5, 560 * size, 120), 900)
  })

  onBeforeUnmount(() => {
    alive = false
    cancelAnimationFrame(frame)
    window.clearTimeout(first)
    motion?.removeEventListener('change', restart)
  })

  return {
    balls,
    fetched,
    streak,
    best,
    toss,
    /** Throws one from somewhere on that side of the yard, for a keyboard. */
    tossFrom: (side: 'left' | 'right' | 'anywhere') => {
      const { width, size } = ground()
      const from = { left: 0.08, right: 0.68, anywhere: 0.2 }[side]
      const spread = side === 'anywhere' ? 0.6 : 0.24
      toss(width * (from + spread * Math.random()), 560 * size)
    }
  }
}
