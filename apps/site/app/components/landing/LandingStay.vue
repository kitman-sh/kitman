<script setup lang="ts">
const stars = [
  { left: '8%', top: '16%', size: 7, delay: 0.4 },
  { left: '22%', top: '9%', size: 5, delay: 2 },
  { left: '41%', top: '19%', size: 6, delay: 1.2 },
  { left: '63%', top: '8%', size: 5, delay: 3 },
  { left: '78%', top: '14%', size: 5, delay: 2.4 },
  { left: '93%', top: '30%', size: 7, delay: 0.9 }
] as const
</script>

<template>
  <section class="stay clip on-ink">
    <span
      v-for="star in stars"
      :key="star.left"
      class="star"
      aria-hidden="true"
      :style="{
        left: star.left,
        top: star.top,
        width: `${star.size}px`,
        height: `${star.size}px`,
        animationDelay: `-${star.delay}s`
      }"
    />
    <div class="wrap halves">
      <div class="stack words">
        <h2 class="display shout">Stay<BallDot /></h2>
        <p class="says">It works on your machine. Literally.</p>
        <ul class="quiet-list">
          <li>Agents run in a sandbox</li>
          <li>SSH keys stay out of reach</li>
          <li>You choose which hosts it can call</li>
        </ul>
        <NuxtLink to="/docs/run/sandbox" class="more">What the sandbox stops<SiteIcon name="arrow" /></NuxtLink>
      </div>
      <div class="night" aria-hidden="true">
        <div class="moon" />
        <div class="house">
          <KitmanKennel body="var(--mint)" roof="var(--white)">
            <g class="eyes">
              <g class="lids">
                <circle cx="103" cy="164" r="6.5" />
                <circle cx="127" cy="164" r="6.5" />
              </g>
            </g>
          </KitmanKennel>
          <div class="ball" />
        </div>
      </div>
    </div>
    <div class="grass" />
  </section>
</template>

<style scoped>
.stay {
  position: relative;
  background: var(--ink);
  color: var(--white);
}

.halves {
  position: relative;
  align-items: end;
  gap: 40px clamp(32px, 6vw, 90px);
  padding-top: clamp(52px, 8vw, 104px);
}

.words {
  gap: 28px;
  padding-bottom: clamp(24px, 8vw, 104px);
}

ul {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

li {
  display: flex;
  align-items: center;
  gap: 12px;
  font-family: var(--display);
  font-size: clamp(20px, 1.9vw, 24px);
  font-weight: 700;
}

li::before {
  flex: none;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--ball);
  content: '';
}

.star {
  position: absolute;
  border-radius: 50%;
  background: var(--butter);
  animation: twinkle 3.6s ease-in-out infinite alternate;
}

@keyframes twinkle {
  to {
    transform: scale(0.35);
  }
}

.night {
  position: relative;
  min-height: clamp(330px, 34vw, 440px);
}

.moon {
  position: absolute;
  top: 0;
  right: 8%;
  width: 74px;
  height: 74px;
  border-radius: 50%;
  background: var(--butter);
}

.house {
  position: absolute;
  bottom: -10px;
  left: 0;
  width: min(400px, 92%);
}

.eyes {
  fill: var(--white);
  animation: eyes 5.5s infinite;
}

@keyframes eyes {
  0%,
  38%,
  88%,
  100% {
    transform: translateX(0);
  }

  42%,
  64% {
    transform: translateX(9px);
  }

  68%,
  84% {
    transform: translateX(-7px);
  }
}

.lids {
  transform-origin: 50% 164px;
  animation: lids 5.5s infinite;
}

@keyframes lids {
  0%,
  30%,
  34%,
  74%,
  78%,
  100% {
    transform: scaleY(1);
  }

  32%,
  76% {
    transform: scaleY(0.05);
  }
}

.ball {
  position: absolute;
  bottom: 10px;
  left: 74%;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: var(--ball);
  animation: roll 7s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

@keyframes roll {
  0%,
  6%,
  94%,
  100% {
    transform: translateX(0);
  }

  46%,
  54% {
    transform: translateX(min(320px, 42vw));
  }
}

.grass {
  position: relative;
  height: 56px;
  background: var(--leaf);
}

@media (min-width: 961px) {
  .words {
    order: 2;
  }
}

@media (max-width: 760px) {
  .star {
    display: none;
  }
}
</style>
