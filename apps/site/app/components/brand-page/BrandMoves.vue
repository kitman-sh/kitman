<script setup lang="ts">
const moves = [
  { name: 'Hop', time: '620 ms', field: 'mint' },
  { name: 'Catch', time: '980 ms', field: 'butter' },
  { name: 'Wag', time: '550 ms', field: 'blush' },
  { name: 'Tilt', time: '300 ms', field: 'blush' },
  { name: 'Land', time: '130 ms', field: 'mint' },
  { name: 'Roll', time: '900 ms', field: 'butter' }
] as const
</script>

<template>
  <section>
    <div class="wrap section">
      <div class="lead">
        <h2 class="display headline">Six moves<BallDot /></h2>
        <p class="says">Squash, stretch, land. Turn motion off, and it sits still. Nothing is lost.</p>
      </div>
      <ul class="quiet-list">
        <li v-for="{ name, time, field } in moves" :key="name" :style="{ background: `var(--${field})` }">
          <div class="stage" :class="`move-${name.toLowerCase()}`" aria-hidden="true">
            <span v-if="name === 'Roll'" class="ball" />
            <div v-else class="mover">
              <KitmanDog
                :class="{ wag: name === 'Wag' }"
                :ground="`var(--${field})`"
                :ball="name === 'Catch' ? 'var(--ball)' : ''"
              />
              <span v-if="name === 'Catch'" class="flying ball" />
            </div>
          </div>
          <p>
            <b class="display">{{ name }}</b>
            <code>{{ time }}</code>
          </p>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--grey);
}

ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(330px, 100%), 1fr));
  gap: 18px;
  margin-top: clamp(30px, 4vw, 52px);
}

li {
  overflow: hidden;
  border-radius: 28px;
}

.stage {
  --far: 130px;

  display: flex;
  align-items: flex-end;
  justify-content: center;
  height: 206px;
}

p:not(.says) {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding: 20px 22px 22px;
}

b {
  font-size: 32px;
}

code {
  font: 600 15px/1.4 var(--code);
}

.dog {
  width: 150px;
}

.ball {
  width: 54px;
  height: 54px;
  border-radius: 50%;
  background: var(--ball);
}

.mover {
  position: relative;
  transform-origin: 50% 100%;
}

.move-hop .mover {
  animation: hop 1.5s infinite cubic-bezier(0.4, 0, 0.6, 1);
}

@keyframes hop {
  8%,
  42% {
    transform: scale(1.13, 0.84);
  }

  26% {
    transform: translateY(-62px) rotate(-7deg) scale(0.96, 1.06);
  }

  50%,
  100% {
    transform: none;
  }
}

.move-catch .mover {
  animation: leap 2.4s infinite cubic-bezier(0.4, 0, 0.6, 1);
}

@keyframes leap {
  0%,
  24% {
    transform: none;
  }

  30% {
    transform: scale(1.12, 0.84);
  }

  42% {
    transform: translateY(-44px) rotate(-12deg);
  }

  56% {
    transform: scale(1.1, 0.88);
  }

  62%,
  100% {
    transform: none;
  }
}

.move-catch :deep(.dog-ball) {
  animation: mouth 2.4s infinite steps(1);
}

@keyframes mouth {
  0%,
  96% {
    opacity: 0;
  }

  42% {
    opacity: 1;
  }
}

/* Without motion the ball is already in its mouth. */
.flying {
  position: absolute;
  top: 38%;
  left: 73%;
  width: 27px;
  height: 27px;
  opacity: 0;
  animation: fly 2.4s infinite linear;
}

@keyframes fly {
  0%,
  14% {
    opacity: 1;
    transform: translate(150px, -190px);
  }

  42% {
    opacity: 1;
    transform: none;
  }

  42.1%,
  100% {
    opacity: 0;
  }
}

.move-tilt :deep(.dog-body) {
  animation: tilt 2s infinite cubic-bezier(0.3, 1.5, 0.5, 1);
}

@keyframes tilt {
  0%,
  30%,
  100% {
    transform: none;
  }

  45%,
  80% {
    transform: rotate(-13deg);
  }
}

.move-land .mover {
  animation: land 1.3s infinite cubic-bezier(0.3, 0, 0.7, 1);
}

@keyframes land {
  0%,
  100% {
    transform: translateY(-96px) scale(0.95, 1.08);
  }

  34%,
  70%,
  86% {
    transform: none;
  }

  42% {
    transform: scale(1.22, 0.72);
  }

  58% {
    transform: scale(0.96, 1.05);
  }
}

.move-roll .ball {
  animation: roll 1.8s infinite alternate cubic-bezier(0.4, 0, 0.6, 1);
}

@keyframes roll {
  from {
    transform: translateX(calc(var(--far) * -1));
  }

  to {
    transform: translateX(var(--far));
  }
}
@media (max-width: 760px) {
  ul {
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  .stage {
    --far: 50px;

    height: 150px;
  }

  .dog {
    width: 112px;
  }

  .flying {
    width: 20px;
    height: 20px;
  }

  p:not(.says) {
    padding: 14px 16px 16px;
  }

  b {
    font-size: 25px;
  }
}
</style>
