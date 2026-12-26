<script setup lang="ts">
/** The sky and the grass over a day. */
const day = [
  { hour: 6, sky: 'var(--butter)', grass: 'var(--butter-ground)' },
  { hour: 9, sky: 'var(--mint)', grass: 'var(--ground)' },
  { hour: 16, sky: 'var(--mint)', grass: 'var(--ground)' },
  { hour: 19, sky: 'var(--ball)', grass: 'color-mix(in srgb, var(--ball), var(--ink) 16%)' },
  { hour: 21.5, sky: 'var(--ink)', grass: 'var(--leaf)' },
  { hour: 24, sky: 'var(--ink)', grass: 'var(--leaf)' }
] as const

const stars = [
  { left: '7%', top: '8%' },
  { left: '16%', top: '52%' },
  { left: '29%', top: '6%' },
  { left: '52%', top: '12%' },
  { left: '63%', top: '44%' },
  { left: '86%', top: '9%' },
  { left: '95%', top: '32%' }
] as const

const hour = ref(10)

const field = (part: 'sky' | 'grass') => {
  const after = day.find(({ hour: at }) => at >= hour.value) ?? day[5]
  const before = day.findLast(({ hour: at }) => at <= hour.value) ?? day[0]
  const share = after === before ? 0 : (hour.value - before.hour) / (after.hour - before.hour)

  return `color-mix(in srgb, ${after[part]} ${Math.round(share * 100)}%, ${before[part]})`
}

const night = computed(() => hour.value > 19.5)

const sunset = computed(() => hour.value > 17.4 && !night.value)

/** The sun goes from one side to the other, and at night so does the moon. */
const light = computed(() => {
  const way = night.value ? (hour.value - 19.5) / 8 + 0.1 : (hour.value - 6) / 14.4

  return { left: `${night.value ? 52 + way * 40 : 36 + way * 57}%`, top: `${96 - Math.sin(Math.PI * way) * 84}%` }
})

const clock = computed(() => {
  const minutes = Math.floor((hour.value % 1) * 4) * 15

  return `${String(Math.floor(hour.value) % 24).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`
})
</script>

<template>
  <section class="clip" :class="{ night }" :style="{ background: field('sky') }">
    <div class="scene" aria-hidden="true">
      <span v-for="star in stars" :key="star.left" class="star" :style="star" />
      <span class="light" :class="{ sunset }" :style="light" />
    </div>
    <div class="wrap words">
      <h2 class="display">One yard.<br />Any hour<BallDot :color="sunset ? 'var(--white)' : 'var(--ball)'" /></h2>
    </div>
    <div class="grass" :style="{ background: field('grass') }">
      <div class="wrap" aria-hidden="true">
        <KitmanDog
          :class="night ? 'dream' : 'wag blink'"
          :night="night"
          :asleep="night"
          :ground="field('sky')"
        />
        <KitmanKennel :body="night ? 'var(--mint)' : 'var(--white)'" :roof="night ? 'var(--white)' : 'var(--ink)'" />
      </div>
      <div class="wrap hours">
        <label for="hour">{{ clock }}</label>
        <input
          id="hour"
          v-model.number="hour"
          type="range"
          min="6"
          max="24"
          step="0.25"
          aria-label="Hour of the day"
          :aria-valuetext="clock"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
section {
  position: relative;
}

.night {
  color: var(--white);
}

.night :focus-visible {
  outline-color: var(--butter);
}

.words {
  position: relative;
  padding-block: clamp(52px, 8vw, 104px) clamp(190px, 21vw, 250px);
}

h2 {
  font-size: clamp(58px, 9.4vw, 132px);
}

.scene {
  position: absolute;
  inset: 0 0 160px;
  overflow: hidden;
}

.star {
  position: absolute;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--butter);
  opacity: 0;
  transition: opacity 0.4s;
}

.night .star {
  opacity: 1;
}

.light {
  position: absolute;
  width: clamp(76px, 8.4vw, 118px);
  aspect-ratio: 1;
  border-radius: 50%;
  background: var(--butter);
  transform: translate(-50%, -50%);
}

.light.sunset {
  background: var(--white);
}

.grass {
  position: relative;
  height: 160px;
}

.grass .wrap:first-child {
  position: absolute;
  inset: auto 0 100%;
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  gap: clamp(16px, 7vw, 100px);
  margin-bottom: -20px;
}

.dog {
  width: clamp(120px, 15vw, 200px);
}

.kennel {
  width: clamp(130px, 20vw, 270px);
}

.dream :deep(.dog-body) {
  animation: dream 2.6s ease-in-out infinite alternate;
}

@keyframes dream {
  from {
    transform: scale(1.03, 0.95);
  }

  to {
    transform: scale(0.99, 1.02);
  }
}

.hours {
  display: flex;
  align-items: center;
  gap: 22px;
  padding-top: 62px;
  color: var(--ink);
}

label {
  min-width: 2.7em;
  font: 900 34px/1 var(--display);
  letter-spacing: -0.03em;
}

input {
  flex: 1;
  min-width: 0;
  height: 44px;
  margin: 0;
  background: none;
  cursor: grab;
  appearance: none;
}

input::-webkit-slider-runnable-track {
  height: 14px;
  border-radius: 7px;
  background: var(--white);
}

input::-moz-range-track {
  height: 14px;
  border-radius: 7px;
  background: var(--white);
}

input::-webkit-slider-thumb {
  width: 44px;
  height: 44px;
  margin-top: -15px;
  border: 0;
  border-radius: 50%;
  background: var(--ball);
  appearance: none;
}

input::-moz-range-thumb {
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 50%;
  background: var(--ball);
}

/* The headline takes the width, so the sun and moon cross below it. */
@media (max-width: 760px) {
  .scene {
    top: 160px;
  }
}
</style>
