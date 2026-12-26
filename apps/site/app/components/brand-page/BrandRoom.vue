<script setup lang="ts">
import { wordBall, wordBox } from '@kitman/brand/dog'

const room = wordBall.r * 2

const left = wordBox.x - room

const top = wordBox.y - room

const width = wordBox.width + room * 2

const height = wordBox.height + room * 2

const balls = [
  { x: left + room / 2, y: top + height / 2 },
  { x: left + width - room / 2, y: top + height / 2 },
  { x: left + width / 2, y: top + room / 2 },
  { x: left + width / 2, y: top + height - room / 2 }
]

const facts = [
  { size: '1 ball', says: 'Clear space on every side' },
  { size: '72 px', says: 'Smallest wordmark' },
  { size: '16 px', says: 'Smallest mark' }
] as const
</script>

<template>
  <section class="clip on-ink">
    <div class="wrap section">
      <h2 class="display headline">Give it room to play<BallDot /></h2>
      <svg :viewBox="`${left} ${top} ${width} ${height}`" aria-hidden="true">
        <rect :x="left" :y="top" :width="width" :height="height" rx="7.6" />
        <circle v-for="ball in balls" :key="`${ball.x} ${ball.y}`" :cx="ball.x" :cy="ball.y" :r="wordBall.r" />
        <use href="#k-mark" />
        <use href="#k-word" />
        <circle :cx="wordBall.x" :cy="wordBall.y" :r="wordBall.r" class="still" />
      </svg>
      <dl>
        <div v-for="{ size, says } in facts" :key="size">
          <dt class="display">{{ size }}</dt>
          <dd>{{ says }}</dd>
        </div>
      </dl>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--ink);
  color: var(--white);
}

svg {
  width: 100%;
  max-width: 940px;
  margin: clamp(30px, 4vw, 48px) auto;
  overflow: visible;
}

rect {
  fill: var(--night);
}

use {
  fill: var(--white);
}

circle {
  fill: var(--ball);
}

circle:not(.still) {
  animation: bob 1.2s cubic-bezier(0.3, 0, 0.7, 1) infinite alternate;
}

@keyframes bob {
  from {
    transform: translateY(1.2px);
  }

  to {
    transform: translateY(-1.2px);
  }
}

dl {
  display: flex;
  flex-wrap: wrap;
  gap: 28px 40px;
  margin: 0;
}

dl div {
  flex: 1 1 180px;
}

dt {
  margin-bottom: 8px;
  color: var(--mint);
  font-size: 46px;
}

dd {
  margin: 0;
  font-weight: 500;
}
</style>
