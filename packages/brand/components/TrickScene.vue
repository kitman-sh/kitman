<script lang="ts">
export type TrickLoop =
  'Research' | 'Firewatch' | 'Tidy' | 'Hillclimb' | 'Sweep' | 'Revert' | 'Review' | 'Hindsight'
</script>

<script setup lang="ts">
import KitmanDog from './KitmanDog.vue'

/** Kitman doing the trick of a Loop, on ground of the colour it stands on. */
const { loop, field } = defineProps<{
  readonly loop: TrickLoop
  readonly field: 'mint' | 'blush' | 'butter' | 'ink'
}>()

const poses = {
  Research: 'dig wag',
  Firewatch: 'guard wag',
  Tidy: 'wag-slow blink',
  Hillclimb: 'race',
  Sweep: 'wag blink',
  Revert: 'over',
  Review: 'wag',
  Hindsight: 'dream'
} as const

/** Where the dirt flies, in px. */
const dirt = [
  { x: -40, y: -70, delay: 0, color: 'var(--leaf)' },
  { x: -74, y: -46, delay: 0.3, color: 'var(--ink)' },
  { x: 18, y: -84, delay: 0.55, color: 'var(--leaf)' },
  { x: -16, y: -96, delay: 0.7, color: 'var(--ink)' }
] as const

/** Where each ball of the herd ends up, and how far it strays. */
const herd = [
  { left: 66, bottom: 8, x: -10, y: -84 },
  { left: 76, bottom: 8, x: 40, y: -52 },
  { left: 86, bottom: 8, x: 46, y: 0 },
  { left: 71, bottom: 28, x: 14, y: -108 },
  { left: 81, bottom: 28, x: -44, y: -36 },
  { left: 76, bottom: 48, x: -56, y: -92 }
] as const

const glints = [
  { left: '72%', top: 22, size: 26, delay: 0 },
  { left: '20%', top: 26, size: 20, delay: 0.8 },
  { left: '82%', top: 84, size: 18, delay: 1.5 }
] as const
</script>

<template>
  <div :class="['scene', loop.toLowerCase()]" aria-hidden="true">
    <KitmanDog
      :class="poses[loop]"
      :ground="`var(--${field})`"
      :night="field === 'ink'"
      :asleep="loop === 'Hindsight'"
    />
    <template v-if="loop === 'Research'">
      <i
        v-for="crumb in dirt"
        :key="crumb.x"
        class="dirt"
        :style="{
          '--x': `${crumb.x}px`,
          '--y': `${crumb.y}px`,
          background: crumb.color,
          animationDelay: `-${crumb.delay}s`
        }"
      />
    </template>
    <svg v-else-if="loop === 'Firewatch'" class="bell" viewBox="0 0 48 52">
      <path d="M24 3v4M8 38c4-4 4-8 4-15a12 12 0 0 1 24 0c0 7 0 11 4 15z" />
      <circle cx="24" cy="46" r="5" />
    </svg>
    <template v-else-if="loop === 'Tidy'">
      <svg class="brush" viewBox="0 0 60 34">
        <rect x="2" y="4" width="56" height="13" rx="6.5" />
        <path d="M12 17v12M20 17v12M28 17v12M36 17v12" />
      </svg>
      <svg
        v-for="glint in glints"
        :key="glint.left"
        class="glint"
        viewBox="0 0 20 20"
        :style="{
          left: glint.left,
          top: `${glint.top}px`,
          width: `${glint.size}px`,
          animationDelay: `-${glint.delay}s`
        }"
      >
        <path d="M10 0c1 6 4 9 10 10-6 1-9 4-10 10-1-6-4-9-10-10 6-1 9-4 10-10z" />
      </svg>
    </template>
    <template v-else-if="loop === 'Hillclimb'">
      <i v-for="(top, index) in [34, 74, 112]" :key="top" class="dash" :style="{ top: `${top}px`, animationDelay: `-${index * 0.17}s` }" />
    </template>
    <template v-else-if="loop === 'Sweep'">
      <i
        v-for="(stray, index) in herd"
        :key="index"
        class="stray"
        :style="{
          '--x': `${stray.x}px`,
          '--y': `${stray.y}px`,
          left: `${stray.left}%`,
          bottom: `${stray.bottom}px`,
          animationDelay: `${index * 0.05}s`
        }"
      />
    </template>
    <div v-else-if="loop === 'Review'" class="lines"><i /><i /></div>
    <template v-else-if="loop === 'Hindsight'">
      <span
        v-for="z in 3"
        :key="z"
        class="zed"
        :style="{
          left: `${57 + z * 7}%`,
          top: `${82 - z * 18}px`,
          fontSize: `${14 + z * 8}px`,
          animationDelay: `-${z}s`
        }"
        >z</span
      >
    </template>
  </div>
</template>

<style scoped>
.scene {
  position: relative;
  flex: none;
  height: 178px;
}

.scene::after {
  position: absolute;
  inset: auto 0 0;
  height: 5px;
  background: currentcolor;
  opacity: 0.12;
  content: '';
}

.scene .dog {
  position: absolute;
  bottom: 4px;
  left: calc(50% - 86px);
  width: 150px;
}

/* Dig */
.dig :deep(.dog-body) {
  animation: dig 0.42s ease-in-out infinite alternate;
}

.dig :deep(.dog-leg) {
  animation: paw 0.21s ease-in-out infinite alternate;
}

@keyframes dig {
  from {
    transform: rotate(16deg) translateY(1px);
  }

  to {
    transform: rotate(22deg) translateY(-1px);
  }
}

@keyframes paw {
  from {
    transform: rotate(-16deg);
  }

  to {
    transform: rotate(18deg);
  }
}

.dirt {
  position: absolute;
  bottom: 8px;
  left: 74%;
  width: 11px;
  height: 11px;
  border-radius: 4px;
  animation: dirt 0.84s cubic-bezier(0.2, 0.6, 0.6, 1) infinite;
}

@keyframes dirt {
  60% {
    transform: translate(var(--x), var(--y));
  }

  100% {
    transform: translate(calc(var(--x) * 1.5), 14px);
  }
}

/* Guard */
.scene.firewatch .dog {
  left: 14%;
}

.guard :deep(.dog-body) {
  animation: bark 2.6s infinite;
}

.guard :deep(.dog-head) {
  animation: bark-head 2.6s infinite;
}

@keyframes bark {
  0%,
  40%,
  50%,
  60%,
  100% {
    transform: none;
  }

  46%,
  54% {
    transform: rotate(-7deg) scale(0.96, 1.06);
  }
}

@keyframes bark-head {
  0%,
  40%,
  50%,
  60%,
  100% {
    transform: none;
  }

  46%,
  54% {
    transform: rotate(-15deg);
  }
}

.bell {
  position: absolute;
  top: 22px;
  right: 14%;
  width: 58px;
  transform-origin: 50% 0;
  animation: ring 2.6s infinite;
}

.bell path {
  fill: var(--ball);
  stroke: var(--ball);
  stroke-width: 5;
  stroke-linecap: round;
  stroke-linejoin: round;
}

@keyframes ring {
  0%,
  30%,
  64%,
  100% {
    transform: none;
  }

  34%,
  42%,
  50%,
  58% {
    transform: rotate(16deg);
  }

  38%,
  46%,
  54% {
    transform: rotate(-16deg);
  }
}

/* Groom */
.brush {
  position: absolute;
  top: 64px;
  left: calc(50% - 98px);
  width: 66px;
  animation: brush 1.1s ease-in-out infinite alternate;
}

.brush rect {
  fill: var(--ball);
}

.brush path {
  stroke: var(--ink);
  stroke-width: 4;
  stroke-linecap: round;
}

@keyframes brush {
  from {
    transform: translate(-6px, -5px) rotate(-14deg);
  }

  to {
    transform: translate(18px, 20px) rotate(10deg);
  }
}

.glint {
  position: absolute;
  fill: var(--white);
  animation: glint 2.2s infinite;
}

@keyframes glint {
  0%,
  50%,
  100% {
    transform: scale(0);
  }

  66% {
    transform: scale(1) rotate(45deg);
  }

  82% {
    transform: scale(0.6) rotate(70deg);
  }
}

/* Race */
.scene.hillclimb .dog {
  left: calc(50% - 70px);
}

.race :deep(.dog-body) {
  animation: race 0.34s ease-in-out infinite alternate;
}

.race :deep(.dog-leg) {
  animation: race-leg 0.34s ease-in-out infinite alternate;
}

.race :deep(.dog-tail) {
  animation: race-tail 0.34s ease-in-out infinite alternate;
}

.race :deep(.dog-ear) {
  transform: rotate(38deg);
}

@keyframes race {
  from {
    transform: rotate(6deg) scale(1.05, 0.95);
  }

  to {
    transform: rotate(-4deg) translateY(-9px) scale(0.98, 1.04);
  }
}

@keyframes race-leg {
  from {
    transform: rotate(12deg);
  }

  to {
    transform: rotate(-26deg);
  }
}

@keyframes race-tail {
  from {
    transform: rotate(-30deg);
  }

  to {
    transform: rotate(-44deg);
  }
}

.dash {
  position: absolute;
  left: 60%;
  width: 54px;
  height: 5px;
  border-radius: 3px;
  background: var(--mint);
  animation: dash 0.5s linear infinite;
}

@keyframes dash {
  from {
    transform: translateX(120px);
  }

  to {
    transform: translateX(-240px);
  }
}

/* Herd */
.scene.sweep .dog {
  left: 8%;
  width: 132px;
}

.stray {
  position: absolute;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--ball);
  animation: gather 4.4s infinite;
}

@keyframes gather {
  0%,
  10%,
  100% {
    transform: translate(var(--x), var(--y));
  }

  44%,
  84% {
    transform: none;
  }
}

/* Roll over */
.over :deep(.dog-body) {
  transform-origin: 18px 34px;
  animation: over 3.2s cubic-bezier(0.5, 0, 0.3, 1) infinite;
}

@keyframes over {
  0%,
  18% {
    transform: none;
  }

  30% {
    transform: rotate(-8deg);
  }

  72%,
  100% {
    transform: rotate(360deg);
  }
}

/* Sniff */
.scene.review .dog {
  animation: sniff 3.4s ease-in-out infinite alternate;
}

.scene.review :deep(.dog-body) {
  transform: rotate(17deg) translateY(1px);
}

.scene.review :deep(.dog-leg) {
  transform: rotate(-17deg);
}

.scene.review :deep(.dog-head) {
  animation: sniff-head 0.24s ease-in-out infinite alternate;
}

@keyframes sniff {
  from {
    transform: translateX(-26px);
  }

  to {
    transform: translateX(30px);
  }
}

@keyframes sniff-head {
  from {
    transform: rotate(3deg);
  }

  to {
    transform: rotate(9deg);
  }
}

.lines {
  position: absolute;
  bottom: 12px;
  left: 60%;
  display: grid;
  gap: 6px;
}

.lines i {
  width: 74px;
  height: 6px;
  border-radius: 3px;
  background: rgb(16 24 43 / 25%);
}

.lines i + i {
  width: 50px;
  background: var(--ball);
}

/* Dream */
.dream :deep(.dog-body) {
  animation: breathe 2.6s ease-in-out infinite alternate;
}

@keyframes breathe {
  from {
    transform: scale(1.03, 0.95);
  }

  to {
    transform: scale(0.99, 1.02);
  }
}

.zed {
  position: absolute;
  font-family: var(--display);
  font-weight: 900;
  line-height: 1.5;
  /* Where it hangs when nothing may move: past the nose. */
  transform: translate(10px, -22px);
  animation: zed 3s ease-in infinite;
}

@keyframes zed {
  from {
    transform: translate(0, 10px) scale(0.4);
  }

  80% {
    transform: translate(10px, -22px) scale(1);
  }

  to {
    transform: translate(14px, -30px) scale(0);
  }
}

/* Still, the wind stays clear of its face. */
@media (prefers-reduced-motion: reduce) {
  .dash {
    left: 84%;
  }
}
</style>
