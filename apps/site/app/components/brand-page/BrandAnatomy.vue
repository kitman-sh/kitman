<script setup lang="ts">
import { dogParts, earGapWidth, eye } from '@kitman/brand/dog'

const parts = [
  { part: 'ear', name: 'Ear', says: 'Folds over the stem. It flaps.' },
  { part: 'snout', name: 'Snout', says: 'The upper arm. Nose to the ball.' },
  { part: 'leg', name: 'Leg', says: 'The lower arm. Mid-step.' },
  { part: 'eye', name: 'Eye', says: 'A hole. The page looks through.' }
] as const

const lit = ref<(typeof parts)[number]['part']>('ear')

const lines = Array.from({ length: 9 }, (_, line) => `M${line * 8} 0V64M0 ${line * 8}H64`).join('')
</script>

<template>
  <section class="clip">
    <div class="wrap section halves">
      <svg viewBox="0 0 64 64" aria-hidden="true">
        <path :d="lines" class="grid" />
        <g :class="{ lit: lit === 'leg' }">
          <path :d="dogParts.leg" /><path :d="dogParts.sock" /><path :d="dogParts.toe" />
        </g>
        <path :d="dogParts.stem" />
        <g :class="{ lit: lit === 'snout' }">
          <path :d="dogParts.snout" /><path :d="dogParts.cheek" /><path :d="dogParts.muzzle" />
        </g>
        <!-- The stem again, over where the snout meets it. -->
        <path d="M20 9 27 14.6 30 13V46L14 40V12z" />
        <circle :cx="eye.x" :cy="eye.y" :r="eye.r" class="eye" :class="{ lit: lit === 'eye' }" />
        <path :d="dogParts.gap" class="gap" :stroke-width="earGapWidth" />
        <path :d="dogParts.ear" :class="{ lit: lit === 'ear' }" />
      </svg>
      <div>
        <h2 class="display headline">Four parts<BallDot /></h2>
        <ul class="quiet-list">
          <li v-for="{ part, name, says } in parts" :key="part">
            <button
              type="button"
              :aria-pressed="lit === part"
              @click="lit = part"
              @focus="lit = part"
              @pointerenter="lit = part"
            >
              <b class="display">{{ name }}</b>
              <span>{{ says }}</span>
            </button>
          </li>
        </ul>
      </div>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--butter);
}

.halves {
  row-gap: 44px;
}

svg {
  width: 100%;
  max-width: 520px;
  overflow: visible;
  fill: var(--ink);
}

path,
circle {
  transition: fill 0.2s;
}

.grid {
  stroke: var(--butter-ground);
  stroke-width: 0.3;
}

.gap {
  fill: none;
  stroke: var(--butter);
  stroke-linecap: round;
  stroke-linejoin: round;
}

.eye {
  fill: var(--butter);
}

.lit,
.eye.lit {
  fill: var(--ball);
}

ul {
  display: grid;
  gap: 6px;
  margin: 30px -22px 0;
}

button {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 18px;
  width: 100%;
  padding: 15px 22px;
  border: 0;
  border-radius: 20px;
  background: none;
  font-weight: 500;
  text-align: left;
  transition: background 0.18s;
}

button[aria-pressed='true'] {
  background: var(--white);
}

b {
  flex: 0 0 116px;
  font-size: 34px;
}

@media (max-width: 760px) {
  ul {
    margin-inline: -10px;
  }

  button {
    display: grid;
    padding-inline: 10px;
  }
}
</style>
