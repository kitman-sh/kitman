<script setup lang="ts">
/** What a Build goes through, and when Kitman lands on it, in seconds of its nine. */
const stops = [
  { name: 'Ready', lands: 0 },
  { name: 'Build', lands: 1.44 },
  { name: 'Test', lands: 2.7 },
  { name: 'Review', lands: 3.96 },
  { name: 'Fetched', lands: 5.22 }
] as const
</script>

<template>
  <section class="fetch clip">
    <div class="wrap section">
      <div class="lead">
        <h2 class="display shout">Fetch<BallDot /></h2>
        <div class="stack side">
          <p class="says">
            Mark a task <b>Ready for agents</b>. It builds, tests, reviews and opens the pull request.
          </p>
          <NuxtLink to="/docs/loops/build" class="more">How a build runs<SiteIcon name="arrow" /></NuxtLink>
        </div>
      </div>
      <div class="level">
        <div class="sky" aria-hidden="true">
          <div class="pole"><i /><span>#482</span></div>
          <div class="run">
            <div class="jump">
              <div class="squash"><KitmanDog class="wag blink" ground="var(--butter)" ball="var(--ball)" /></div>
            </div>
          </div>
        </div>
        <ol class="quiet-list stops">
          <li v-for="stop in stops" :key="stop.name" :style="{ animationDelay: `${stop.lands - 9}s` }">
            {{ stop.name }}
          </li>
        </ol>
      </div>
    </div>
  </section>
</template>

<style scoped>
.fetch {
  background: var(--butter);
}

.side {
  flex: 0 1 460px;
  gap: 10px;
}

.level {
  position: relative;
  margin-top: clamp(130px, 13vw, 176px);
}

.sky {
  position: absolute;
  inset: auto 0 100%;
  height: 0;
}

.stops {
  display: flex;
}

.stops li {
  display: flex;
  flex: 1 1 0;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: clamp(52px, 6vw, 76px);
  margin-inline: clamp(3px, 0.7vw, 10px);
  border-radius: clamp(14px, 1.6vw, 22px);
  background: var(--white);
  font-family: var(--display);
  font-size: clamp(13px, 1.8vw, 24px);
  font-weight: 800;
  letter-spacing: -0.015em;
  animation: press 9s infinite;
}

.stops li:last-child {
  background: var(--mint);
}

@keyframes press {
  0%,
  6%,
  100% {
    transform: none;
  }

  1.5% {
    transform: translateY(10px);
  }

  4% {
    transform: translateY(-3px);
  }
}

.pole {
  position: absolute;
  right: 2.5%;
  bottom: 0;
  width: 98px;
  height: 168px;
  overflow: hidden;
}

.pole i {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 7px;
  height: 160px;
  border-radius: 4px 4px 0 0;
  background: var(--ink);
}

.pole span {
  position: absolute;
  top: 14px;
  left: 7px;
  padding: 7px 14px 7px 12px;
  border-radius: 0 10px 10px 0;
  background: var(--ball);
  font: 700 20px/1.5 var(--code);
  animation: hoist 9s infinite;
}

@keyframes hoist {
  0%,
  58%,
  94%,
  100% {
    transform: translateY(84px);
  }

  66% {
    transform: translateY(-6px);
  }

  68%,
  90% {
    transform: none;
  }
}

/* It stands on the fourth stop when nothing may move. */
.run {
  position: absolute;
  bottom: 0;
  left: 0;
  width: 20%;
  transform: translateX(300%);
  animation: run 9s linear infinite;
}

@keyframes run {
  0%,
  9%,
  100% {
    transform: translateX(0);
  }

  16%,
  23% {
    transform: translateX(100%);
  }

  30%,
  37% {
    transform: translateX(200%);
  }

  44%,
  51% {
    transform: translateX(300%);
  }

  58%,
  84% {
    transform: translateX(400%);
  }

  92% {
    transform: translateX(560%);
  }

  92.01% {
    transform: translateX(-180%);
  }
}

.jump {
  animation: jump 9s infinite;
}

@keyframes jump {
  0%,
  9%,
  16%,
  23%,
  30%,
  37%,
  44%,
  51% {
    transform: none;
    animation-timing-function: cubic-bezier(0.2, 0.6, 0.4, 1);
  }

  12.5%,
  26.5%,
  40.5%,
  54.5% {
    transform: translateY(-64px) rotate(-7deg);
    animation-timing-function: cubic-bezier(0.6, 0, 0.8, 0.4);
  }

  58%,
  64%,
  70%,
  76%,
  85%,
  92%,
  100% {
    transform: none;
  }

  67%,
  73% {
    transform: translateY(-34px);
  }

  89% {
    transform: translateY(-44px) rotate(6deg);
  }

  96% {
    transform: translateY(-44px) rotate(-6deg);
  }
}

.squash {
  display: flex;
  justify-content: center;
  margin-bottom: -2px;
  transform-origin: 50% 100%;
  animation: squash 9s infinite;
}

@keyframes squash {
  0%,
  8%,
  16%,
  19.5%,
  22%,
  30%,
  33.5%,
  36%,
  44%,
  47.5%,
  50%,
  58%,
  61.5%,
  100% {
    transform: none;
  }

  9.5%,
  23.5%,
  37.5%,
  51.5% {
    transform: scale(1.12, 0.84);
  }

  12%,
  26%,
  40%,
  54% {
    transform: scale(0.92, 1.1);
  }

  17.2%,
  31.2%,
  45.2%,
  59.2% {
    transform: scale(1.14, 0.8);
  }
}

.squash .dog {
  width: 134px;
}

@media (max-width: 760px) {
  .squash .dog {
    width: 66px;
  }

  .stops li {
    font-size: 11.5px;
    letter-spacing: -0.03em;
  }

  .pole {
    transform: scale(0.72);
    transform-origin: 100% 100%;
  }
}
</style>
