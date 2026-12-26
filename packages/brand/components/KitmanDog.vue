<script setup lang="ts">
import { computed } from 'vue'
import { brow, earGapWidth, eye } from '../src/dog'

/** Kitman, a golden mountain dog. Its size is its CSS width. */
const {
  night = false,
  tip = 'var(--white)',
  ball = '',
  asleep = false,
  ground = ''
} = defineProps<{
  /** The colour it stands on, which shows through its eye and round its ear: mint by day and ink by night unless given. */
  readonly ground?: string
  /** Its golden coat, for dark grounds. */
  readonly night?: boolean
  /** Its white parts. On white they are butter. */
  readonly tip?: string
  /** The ball in its mouth, in this colour. */
  readonly ball?: string
  readonly asleep?: boolean
}>()

const coat = computed(() => (night ? 'var(--butter)' : 'var(--ink)'))

const hole = computed(() => ground || (night ? 'var(--ink)' : 'var(--mint)'))
</script>

<template>
  <svg class="dog" viewBox="-26 0 88 60" aria-hidden="true">
    <g class="dog-body">
      <g class="dog-tail">
        <use href="#k-tail" :fill="coat" />
        <use href="#k-tip" :fill="tip" />
      </g>
      <g class="dog-leg">
        <use href="#k-leg" :fill="coat" />
        <use href="#k-sock" fill="var(--gold)" />
        <use href="#k-toe" :fill="tip" />
      </g>
      <circle v-if="ball" class="dog-ball" cx="46.5" cy="32" r="8" :fill="ball" />
      <use href="#k-stem" :fill="coat" />
      <g class="dog-head">
        <use href="#k-snout" :fill="coat" />
        <use href="#k-cheek" fill="var(--gold)" />
        <use :href="night ? '#k-rim' : '#k-muzzle'" :fill="tip" />
        <use href="#k-nose" fill="var(--ink)" />
      </g>
      <circle :cx="brow.x" :cy="brow.y" :r="brow.r" fill="var(--gold)" />
      <path
        v-if="asleep"
        d="M21.6 21.6q3.7 2.6 7.4 0"
        fill="none"
        :stroke="hole"
        stroke-width="2"
        stroke-linecap="round"
      />
      <circle v-else class="dog-eye" :cx="eye.x" :cy="eye.y" :r="eye.r" :fill="hole" />
      <g class="dog-ear">
        <use
          href="#k-gap"
          fill="none"
          :stroke="hole"
          :stroke-width="earGapWidth"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <use href="#k-ear" :fill="coat" />
      </g>
      <slot />
    </g>
  </svg>
</template>
