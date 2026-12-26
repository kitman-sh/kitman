import type { ShallowRef } from 'vue'

type Point = readonly [x: number, y: number]

type Elements = {
  readonly stage: Readonly<ShallowRef<HTMLElement | null>>
  /** Kitman, at home on the grass. */
  readonly home: Readonly<ShallowRef<HTMLElement | null>>
  readonly kennel: Readonly<ShallowRef<HTMLElement | null>>
  readonly card: Readonly<ShallowRef<HTMLElement | null>>
  /** The headline's full stop: the ball. */
  readonly dot: Readonly<ShallowRef<HTMLElement | null>>
  readonly ball: Readonly<ShallowRef<HTMLElement | null>>
  /** The ball's trail. */
  readonly trail: Readonly<ShallowRef<SVGPathElement | null>>
}

/** How Kitman stands: where, how it is turned and squashed, and what it holds. */
type Pose = {
  x: number
  y: number
  flip: number
  turn: number
  wide: number
  tall: number
  head: number
  leg: number
  tail: number
  wag: number
  mouth: '' | 'ball' | 'slip'
  gaze: Point
  look: Point
  /** The size of the full stop, 0 while Kitman has it. */
  dot: number
  ear: number
  earSpeed: number
  lastY: number
}

type Puff = { readonly text: string; readonly left: string; readonly top: string }

export const ideas = [
  { text: 'SSO', task: 'Add SSO to the admin app' },
  { text: 'Flaky test', task: 'Fix the flaky login test' },
  { text: 'Search', task: 'Make search twice as fast' }
] as const

const firstTask = ideas[0].task

/** Height of the trail's canvas, in px. */
export const trailHeight = 420

/** Up to this width, in px, the card is under the grass. */
const narrow = 900

const between = (from: number, to: number, k: number) => from + (to - from) * k

const mix = (from: Point, to: Point, k: number): Point => [between(from[0], to[0], k), between(from[1], to[1], k)]

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value))

const arch = (k: number) => Math.sin(Math.PI * k)

/**
 * The game at the top of the site. The headline's full stop drops onto the card and takes the task with it; Kitman
 * leaps for it, works in its kennel and brings back a pull request. It plays by itself until someone takes over.
 *
 * x and y are px from Kitman's place on the grass, y upwards.
 */
export function useThrow(elements: Elements) {
  const phase = ref<'idle' | 'out' | 'back'>('idle')
  const task = ref<string>(firstTask)
  const thrown = ref<string>(firstTask)
  const pullRequest = ref(481)
  const merged = ref(false)
  const working = ref(false)
  const puffs = ref<readonly Puff[]>([])

  const pose: Pose = {
    x: 0,
    y: 0,
    flip: 1,
    turn: 0,
    wide: 1,
    tall: 1,
    head: 0,
    leg: 0,
    tail: 0,
    wag: 1,
    mouth: '',
    gaze: [0, 0],
    look: [0, 0],
    dot: 1,
    ear: 0,
    earSpeed: 0,
    lastY: 0
  }

  /** The ball in the air: where, and how squashed. */
  let flying: { readonly at: Point; readonly wide: number; readonly tall: number } | undefined

  /** The trail: a curve, and the part of it that shows. */
  let curve: { readonly points: readonly [Point, Point, Point]; readonly from: number; readonly to: number } | undefined

  let alive = false
  let visible = true
  let busy = false
  let cheering = false
  let touched = false
  let frame = 0
  let motion: MediaQueryList | undefined
  let watcher: IntersectionObserver | undefined
  const timers = new Set<number>()

  const still = () => motion?.matches === true

  const later = (ms: number, run: () => void) => {
    const timer = window.setTimeout(() => {
      timers.delete(timer)

      if (alive) run()
    }, ms)

    timers.add(timer)
  }

  const wait = (ms: number) => new Promise<void>(done => later(ms, done))

  /** Calls `draw` with 0 to 1 over `ms`. */
  const tween = (ms: number, draw: (k: number) => void) => {
    if (still()) {
      draw(1)

      return Promise.resolve()
    }

    return new Promise<void>(done => {
      const start = performance.now()

      const step = () => {
        if (!alive) return
        const k = Math.min(1, (performance.now() - start) / ms)
        draw(k)

        if (k < 1) requestAnimationFrame(step)
        else done()
      }

      step()
    })
  }

  const stand = () => {
    Object.assign(pose, { x: 0, y: 0, flip: 1, turn: 0, wide: 1, tall: 1, head: 0, leg: 0, tail: 0 })
  }

  const rest = () => {
    stand()
    Object.assign(pose, { mouth: '', dot: 1 })
    flying = undefined
    curve = undefined
  }

  const draw = (now: number) => {
    const home = elements.home.value

    if (home === null) return
    const moves = !still()
    pose.gaze = mix(pose.gaze, pose.look, 0.14)
    // The ear hangs on a spring: it stays behind when Kitman jumps, and flies up when it falls.
    const lift = clamp((pose.lastY - pose.y) * 7, -9, 64)
    pose.earSpeed = (pose.earSpeed + (lift - pose.ear) * 0.16) * 0.78
    pose.ear += pose.earSpeed
    pose.lastY = pose.y
    const beat = (now / 140) * pose.wag

    const part = (name: string, transform: string) =>
      home.querySelector<SVGElement>(`.dog-${name}`)?.style.setProperty('transform', transform)

    home.style.transform = `translate(${pose.x}px, ${-pose.y}px) scaleX(${pose.flip})`
    part('body', `rotate(${pose.turn}deg) scale(${pose.wide}, ${pose.tall})`)
    part('tail', `rotate(${pose.tail + (moves ? Math.sin(beat) * 11 : 0)}deg)`)
    part('leg', `rotate(${pose.leg}deg)`)
    part('head', `rotate(${pose.head}deg)`)
    part('ear', `rotate(${moves ? pose.ear + Math.sin(beat - 0.7) * 2.4 : 0}deg)`)
    const lid = moves && now % 3700 > 3570 ? 0.08 : 1
    part('eye', `translate(${pose.gaze[0] * pose.flip}px, ${pose.gaze[1]}px) scaleY(${lid})`)
    home.dataset.mouth = pose.mouth

    elements.dot.value?.style.setProperty('transform', `scale(${pose.dot})`)
    const ball = elements.ball.value

    if (ball !== null) {
      ball.hidden = flying === undefined

      if (flying !== undefined)
        ball.style.transform = `translate(${flying.at[0]}px, ${-flying.at[1]}px) scale(${flying.wide}, ${flying.tall})`
    }

    elements.trail.value?.setAttribute('d', trailPath())
  }

  const trailPath = () => {
    if (curve === undefined || curve.to <= curve.from) return ''
    const [start, bend, end] = curve.points
    const at = (k: number, m: number) => mix(mix(start, bend, k), mix(bend, end, k), m)
    const point = ([x, y]: Point) => `${x.toFixed(1)} ${(trailHeight - y).toFixed(1)}`

    return `M${point(at(curve.from, curve.from))}Q${point(at(curve.from, curve.to))} ${point(at(curve.to, curve.to))}`
  }

  const tick = (now: number) => {
    if (!alive || !visible) return
    draw(now)
    frame = requestAnimationFrame(tick)
  }

  /** Where things are, in px from the stage's left edge and up from the grass. */
  const places = () => {
    const stage = elements.stage.value
    const home = elements.home.value
    const kennel = elements.kennel.value

    if (stage === null || home === null || kennel === null) return undefined
    const box = stage.getBoundingClientRect()
    const grass = Number.parseFloat(getComputedStyle(stage).getPropertyValue('--grass'))

    const middle = (element: HTMLElement): Point => {
      const { left, top, width, height } = element.getBoundingClientRect()

      return [left + width / 2 - box.left, box.bottom - top - height / 2 - grass]
    }

    return {
      small: box.width <= narrow,
      home: home.offsetLeft + home.offsetWidth / 2,
      door: kennel.offsetLeft + kennel.offsetWidth / 2,
      /** Kitman's size against the size its leaps were drawn for. */
      size: home.offsetWidth / 178,
      card: elements.card.value === null ? ([box.width * 0.75, 100] as const) : middle(elements.card.value),
      dot: elements.dot.value === null ? ([box.width * 0.8, 500] as const) : middle(elements.dot.value)
    }
  }

  const hop = (from: number, to: number, height: number, ms: number, hops: number) =>
    tween(ms, k => {
      const along = (k * hops) % 1
      const up = k >= 1 ? 0 : arch(along)
      const lands = k < 1 && (along < 0.12 || along > 0.9)
      pose.x = between(from, to, k)
      pose.y = height * up
      pose.turn = (along < 0.5 ? -9 : 9) * up
      pose.leg = k >= 1 ? 0 : 6 - 20 * up
      pose.tail = -24 * up
      pose.wide = k >= 1 ? 1 : lands ? 1.1 : 0.97
      pose.tall = k >= 1 ? 1 : lands ? 0.88 : 1.05
    })

  async function play(byItself: boolean) {
    const home = elements.home.value
    const place = places()

    if (busy || home === null || place === undefined) return
    const text = task.value.trim() === '' ? firstTask : task.value.trim()

    if (still()) {
      thrown.value = text
      pullRequest.value += 1
      merged.value = false
      phase.value = 'back'

      return
    }

    busy = true
    // The full stop drops out of the headline onto the card, and takes the task with it.
    const { card, dot, size, small } = place
    pose.dot = 0
    pose.look = [1.6, -1.8]
    await tween(430, k => {
      flying = { at: [between(dot[0], card[0], k), between(dot[1], card[1], k * k) + 60 * arch(k)], wide: 1, tall: 1 }
    })
    elements.card.value?.classList.add('taken')
    await tween(230, k => {
      const swell = 1 + 0.5 * arch(k)
      flying = { at: [card[0] - 60 * k, card[1] + 70 * k], wide: swell, tall: swell }
    })
    thrown.value = text
    phase.value = 'out'

    // A long throw over Kitman, which turns and leaps for it.
    const start: Point = [card[0] - 60, card[1] + 70]
    const caught: Point = [between(place.home, place.door, small ? 0.42 : 0.4), small ? 96 : 128]
    const points = [start, [(start[0] + caught[0]) / 2, small ? 380 : 470], caught] as const
    await tween(980, k => {
      const at = mix(mix(points[0], points[1], k), mix(points[1], points[2], k), k)
      flying = { at, wide: 1.06, tall: 0.95 }
      curve = { points, from: Math.max(0, k - 0.62), to: k }
      pose.look = [clamp((at[0] - place.home) / 90, -1.8, 1.8), -1.8]

      if (k > 0.44) pose.flip = -1

      if (k > 0.5 && k < 0.64) {
        pose.wide = 1.12
        pose.tall = 0.84
      }

      if (k >= 0.64) {
        const leap = (k - 0.64) / 0.36
        pose.wide = 0.95
        pose.tall = 1.07
        pose.x = (caught[0] + 26 * size - place.home) * leap
        pose.y = (caught[1] - 58 * size) * (1 - (1 - leap) ** 3)
        pose.turn = -13 * leap
        pose.head = -9 * leap
        pose.leg = -14 * leap
        pose.tail = 16 * leap
      }
    })

    flying = undefined
    pose.mouth = 'ball'
    pose.wag = 1.7
    const { x: fromX, y: fromY } = pose
    void tween(420, k => {
      curve = k < 1 ? { points, from: between(0.38, 1, k), to: 1 } : undefined
    })
    await tween(250, k => {
      pose.y = fromY * (1 - k * k)
      pose.x = fromX - 24 * k
      pose.turn = -13 * (1 - k)
      pose.head = -9 * (1 - k)
      pose.leg = -14 * (1 - k)
    })
    await hop(pose.x, place.door - place.home, 34 * size, 620, 3)

    // In the kennel.
    home.style.visibility = 'hidden'
    working.value = true

    for (const puff of [
      { text: 'Build', left: '-6%', top: '-14%' },
      { text: 'Test', left: '46%', top: '-34%' },
      { text: 'Review', left: '62%', top: '4%' }
    ]) {
      await wait(560)
      puffs.value = [...puffs.value, puff]
    }

    await wait(760)
    working.value = false

    // Home again, with the pull request.
    pose.flip = 1
    pose.mouth = 'slip'
    pose.look = [1.4, -0.4]
    home.style.visibility = ''
    await hop(place.door - place.home, 0, 40 * size, 1050, small ? 3 : 5)
    puffs.value = []
    await tween(130, k => {
      pose.head = -10 * k
      pose.tall = 1 + 0.05 * k
    })
    pose.mouth = ''
    pullRequest.value += 1
    merged.value = false
    phase.value = 'back'
    await tween(220, k => {
      pose.head = -10 * (1 - k)
      pose.tall = 1.05 - 0.05 * k
    })
    busy = false

    if (byItself)
      later(3600, () => {
        if (!touched && phase.value === 'back' && !merged.value) void land(true)
      })
  }

  async function land(byItself: boolean) {
    if (merged.value) return
    merged.value = true
    void tween(520, k => {
      pose.dot = k < 1 ? 1 + 0.55 * arch(k) * (1 - k) - (1 - k) ** 4 : 1
    })
    await cheer()

    if (!byItself) return
    await wait(2400)

    if (touched) return
    reset()
    later(2200, playByItself)
  }

  async function cheer() {
    if (still() || cheering) return
    cheering = true
    pose.wag = 2.2

    for (const _ of [1, 2]) {
      if (busy) break
      await tween(90, k => {
        pose.wide = 1 + 0.12 * k
        pose.tall = 1 - 0.16 * k
      })
      await tween(330, k => {
        pose.y = 54 * arch(k)
        pose.wide = 0.95
        pose.tall = 1.07
        pose.turn = -6 * arch(k)
        pose.head = -10 * arch(k)
      })
    }

    await tween(130, k => {
      pose.wide = 1.12 - 0.12 * k
      pose.tall = 0.86 + 0.14 * k
    })

    // A throw that began meanwhile keeps its ball.
    if (busy) stand()
    else rest()
    cheering = false
    later(900, () => {
      pose.wag = 1
    })
  }

  const reset = () => {
    const last = ideas.findIndex(idea => idea.task === task.value)
    task.value = (ideas[(last + 1) % ideas.length] ?? ideas[0]).task
    merged.value = false
    phase.value = 'idle'
    pose.dot = 1
  }

  /** Waits until someone can see it. */
  const playByItself = () => {
    if (touched) return

    if (visible) void play(true)
    else later(1200, playByItself)
  }

  const restart = () => {
    cancelAnimationFrame(frame)

    if (still()) {
      rest()
      draw(0)
    } else frame = requestAnimationFrame(tick)
  }

  onMounted(() => {
    alive = true
    motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    motion.addEventListener('change', restart)
    watcher = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting === true

      if (visible) restart()
    })

    if (elements.stage.value !== null) watcher.observe(elements.stage.value)
    restart()

    if (!still()) later(1600, playByItself)
  })

  onBeforeUnmount(() => {
    alive = false
    cancelAnimationFrame(frame)
    motion?.removeEventListener('change', restart)
    watcher?.disconnect()

    for (const timer of timers) window.clearTimeout(timer)
  })

  return {
    phase,
    task,
    thrown,
    pullRequest,
    merged,
    working,
    puffs,
    /** Someone took over: it stops playing by itself. */
    touch: () => {
      touched = true
    },
    throwIt: () => {
      touched = true
      void play(false)
    },
    merge: () => {
      touched = true
      void land(false)
    },
    again: () => {
      touched = true
      reset()
    },
    pet: () => {
      if (!busy) void cheer()
    },
    /** Its eye follows the pointer. */
    watchPointer: (event: PointerEvent) => {
      const home = elements.home.value

      if (busy || still() || home === null) return
      const box = home.getBoundingClientRect()
      const x = event.clientX - (box.left + box.width * 0.52)
      const y = event.clientY - (box.top + box.height * 0.4)
      const distance = Math.hypot(x, y) || 1
      pose.look = [(2 * x) / distance, (2 * y) / distance]
    }
  }
}
