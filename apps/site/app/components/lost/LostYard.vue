<script setup lang="ts">
const lines = [
  'It went over the fence.',
  'Got one. Still not your page.',
  'Nope. That one’s a ball too.',
  'Good arm.',
  'Your page is flat. These are round.',
  'Again. Again. Again.',
  'You do know there’s a way home?',
  'Best page on the site, honestly.'
] as const

const stage = useTemplateRef<HTMLElement>('stage')

const dog = useTemplateRef<HTMLElement>('dog')

const sky = useTemplateRef<HTMLButtonElement>('sky')

const { balls, fetched, streak, best, toss, tossFrom } = useYard({ stage, dog })

const line = computed(() => lines[Math.min(fetched.value, lines.length - 1)])

/** The grass is this high above the yard's bottom edge. */
const grass = 46

const throwFrom = (event: MouseEvent) => {
  const box = stage.value?.getBoundingClientRect()

  // A keyboard's click has no place.
  if (box === undefined || event.detail === 0) tossFrom('anywhere')
  else toss(event.clientX - box.left, Math.max(120, box.bottom - event.clientY - grass))
}

/** Arrows and space throw, unless they are meant for something else on the page. */
const throwWithKey = (event: KeyboardEvent) => {
  const at = document.activeElement

  if (event.repeat || event.altKey || event.ctrlKey || event.metaKey || (at !== document.body && at !== sky.value)) return

  if (event.key === 'ArrowLeft') tossFrom('left')
  else if (event.key === 'ArrowRight') tossFrom('right')
  // The sky is a button, so a space on it is a click already.
  else if (event.key === ' ' && at !== sky.value) {
    event.preventDefault()
    tossFrom('anywhere')
  }
}

onMounted(() => window.addEventListener('keydown', throwWithKey))

onBeforeUnmount(() => window.removeEventListener('keydown', throwWithKey))
</script>

<template>
  <div ref="stage" class="yard">
    <div class="over" aria-hidden="true" />
    <LostFence />
    <div class="grass" aria-hidden="true" />
    <div class="sign" aria-hidden="true">404</div>
    <button ref="sky" type="button" class="sky" aria-label="Throw a ball" @click="throwFrom" />
    <div class="floor" aria-hidden="true">
      <template v-for="(ball, index) in balls" :key="index">
        <i class="shade" :style="{ transform: `translateX(${ball.x}px) scale(${Math.max(0.35, 1 - ball.y / 900)})` }" />
        <i class="ball" :style="{ transform: `translate(${ball.x}px, ${-ball.y}px)` }" />
      </template>
      <div ref="dog" class="fetcher"><KitmanDog ground="var(--butter)" ball="var(--ball)" /></div>
    </div>
    <div class="wrap words">
      <SiteHeader />
      <h1 class="display">Failed to fetch<BallDot /></h1>
      <p role="status">{{ line }}</p>
      <div class="ways">
        <NuxtLink to="/" class="button">Take me home<SiteIcon name="arrow" /></NuxtLink>
        <NuxtLink to="/docs" class="button button-white">Sniff through the docs</NuxtLink>
        <span v-if="fetched === 0" class="hint">
          Or throw a ball: <span class="mouse">click anywhere, or press space.</span><span class="touch">tap anywhere.</span>
        </span>
        <span v-else class="score">
          <b>{{ fetched }}</b> fetched<template v-if="best > 1">, <b>{{ streak > 1 ? streak : best }}</b> {{ streak > 1 ? 'in a row before they bounced' : 'in a row at best' }}</template>
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.yard {
  --size: 230px;

  position: relative;
  height: max(100svh, 700px);
  overflow: hidden;
  background: var(--mint);
}

.over {
  position: absolute;
  bottom: 196px;
  left: 81%;
  width: 66px;
  height: 66px;
  border-radius: 50%;
  background: var(--ball);
  animation: lost 2.3s infinite;
}

@keyframes lost {
  0%,
  100% {
    transform: translateY(118px) scale(1.12, 0.84);
    animation-timing-function: cubic-bezier(0.2, 0.7, 0.4, 1);
  }

  48% {
    transform: translateY(-104px);
    animation-timing-function: cubic-bezier(0.6, 0, 0.8, 0.3);
  }
}

.grass {
  position: absolute;
  inset: auto 0 0;
  height: 104px;
  background: var(--ground);
}

.sign {
  position: absolute;
  right: 9%;
  bottom: 150px;
  padding: 8px 18px;
  border-radius: 12px;
  background: var(--ink);
  color: var(--butter);
  font-family: var(--display);
  font-size: 42px;
  font-weight: 900;
  line-height: 1.2;
  letter-spacing: -0.02em;
  transform: rotate(-3deg);
}

.sky {
  position: absolute;
  inset: 0;
  width: 100%;
  padding: 0;
  border: 0;
  background: none;
  cursor: crosshair;
  touch-action: manipulation;
}

.sky:focus-visible {
  outline-offset: -10px;
}

.floor {
  position: absolute;
  bottom: 46px;
  left: 0;
  width: 0;
  height: 0;
  pointer-events: none;
}

.ball,
.shade {
  position: absolute;
  border-radius: 50%;
}

.ball {
  bottom: calc(var(--size) * -0.1);
  left: calc(var(--size) * -0.1);
  width: calc(var(--size) * 0.2);
  height: calc(var(--size) * 0.2);
  background: var(--ball);
}

.shade {
  bottom: -8px;
  left: calc(var(--size) * -0.1);
  width: calc(var(--size) * 0.2);
  height: 12px;
  background: rgb(16 24 43 / 20%);
}

.fetcher {
  position: absolute;
  bottom: -4px;
  left: calc(var(--size) / -2);
  width: var(--size);
  transform: translateX(max(130px, 21vw));
  transform-origin: 50% 100%;
}

.fetcher:not([data-mouthful='true']) :deep(.dog-ball) {
  display: none;
}

/* The sky takes the clicks between the words. */
.words {
  position: relative;
  pointer-events: none;
}

.words :deep(.top) > *,
.ways a {
  pointer-events: auto;
}

h1 {
  margin-top: clamp(16px, 2.4vw, 34px);
  font-size: clamp(64px, 11.6vw, 172px);
  line-height: 0.84;
  letter-spacing: -0.052em;
}

p {
  min-height: 1.4em;
  margin-top: 26px;
  font-size: clamp(20px, 1.7vw, 24px);
  font-weight: 600;
  line-height: 1.35;
}

.ways {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 24px;
}

.hint,
.score {
  margin-left: 6px;
  font-size: 18px;
  font-weight: 600;
}

.score b {
  font-family: var(--display);
  font-size: 26px;
  font-weight: 900;
}

.touch {
  display: none;
}

@media (pointer: coarse) {
  .mouse {
    display: none;
  }

  .touch {
    display: inline;
  }
}

@media (max-width: 760px) {
  .yard {
    --size: 150px;
  }

  .over {
    width: 48px;
    height: 48px;
  }

  .sign {
    right: 6%;
    font-size: 32px;
  }

  .hint,
  .score {
    flex-basis: 100%;
    margin-left: 0;
  }
}
</style>
