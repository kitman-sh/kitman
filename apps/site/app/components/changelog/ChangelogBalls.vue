<script setup lang="ts">
import { dayText, lowestPlace, shortDayText, versionDays, type Release, type Version } from '#shared/releases'
import { site } from '#shared/site'

const { versions, releases } = defineProps<{
  readonly versions: readonly Version[]
  readonly releases: readonly Release[]
}>()

/** Days that show: on a wide screen, and on a phone. */
const wide = 30

const narrow = 15

/** Days Kitman takes up. */
const seat = 3

const days = computed(() => versionDays(versions, wide))

/** From one ball to the one on top of it, in px. */
const step = computed(() => Math.min(20.4, 390 / Math.max(1, ...days.value.map(day => day.versions.length))))

/** Kitman sits where the piles are lowest, among the days that also show on a phone. */
const place = computed(() => {
  const { from, height } = lowestPlace(
    days.value.slice(-narrow).map(day => day.versions.length),
    seat
  )

  return { '--after': narrow - from - seat, '--up': height }
})

const newest = computed(() => versions.at(-1)?.version)

const most = computed(() =>
  days.value.reduce((best, day) => (day.versions.length > best.versions.length ? day : best), {
    day: '',
    versions: Array.of<string>()
  })
)

const noted = computed(() => new Set(releases.map(release => release.version)))

const addressOf = (version: string) =>
  noted.value.has(version) ? `#${version}` : `${site.repo}/releases/tag/${version}`

const pointed = ref<Version>()

const labelled = (index: number) => (wide - 1 - index) % 7 === 0
</script>

<template>
  <section class="hero clip">
    <div class="wrap">
      <SiteHeader />
      <div class="lead">
        <h1 class="display">Fresh fetches<BallDot /></h1>
        <p>
          <b>{{ versions.length }} versions.</b> One ball each.<br />
          <span v-if="pointed"><b>{{ pointed.version }}</b>, {{ dayText(pointed.day) }}</span>
          <span v-else>Since {{ dayText(versions[0]?.day ?? '') }}.</span>
        </p>
      </div>
      <p class="sr-only">
        The most versions in one day: {{ most.versions.length }}, on {{ dayText(most.day) }}.
      </p>
      <!-- The list below has the same links, so a keyboard passes over the balls. -->
      <div
        class="chart"
        :style="{ '--wide': wide, '--narrow': narrow, '--step': `${step}px` }"
        aria-hidden="true"
        @pointerleave="pointed = undefined"
      >
        <div v-for="(day, index) in days" :key="day.day" :class="['day', { older: index < wide - narrow }]">
          <a
            v-for="(version, nth) in day.versions"
            :key="version"
            :href="addressOf(version)"
            :class="{ newest: version === newest }"
            :style="{ animationDelay: `${(index * 0.045 + nth * 0.03).toFixed(2)}s` }"
            tabindex="-1"
            @pointerenter="pointed = { version, day: day.day }"
          />
          <time v-if="labelled(index)">{{ shortDayText(day.day) }}</time>
        </div>
        <KitmanDog class="wag blink" :style="place" />
      </div>
    </div>
  </section>
</template>

<style scoped>
.hero {
  padding-bottom: 76px;
  background: var(--mint);
}

.lead {
  gap: 18px 50px;
  padding-top: 26px;
}

h1 {
  font-size: clamp(60px, 10vw, 142px);
  line-height: 0.86;
  letter-spacing: -0.048em;
}

.lead p {
  flex: 0 1 290px;
  margin-bottom: 12px;
  font-size: 21px;
  font-weight: 500;
  line-height: 1.4;
}

.chart {
  --days: var(--wide);
  --day: calc(100cqw / var(--days));

  position: relative;
  display: flex;
  align-items: flex-end;
  container-type: inline-size;
  min-height: 160px;
  margin-top: 34px;
  border-bottom: 5px solid var(--ink);
}

.day {
  position: relative;
  display: flex;
  flex: 1 1 0;
  flex-direction: column-reverse;
  align-items: center;
}

a {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: var(--step);
  animation: drop 0.6s cubic-bezier(0.3, 1.35, 0.5, 1) backwards;
}

a::before {
  width: calc(var(--step) * 0.9);
  aspect-ratio: 1;
  border-radius: 50%;
  background: var(--ball);
  transition: transform 0.2s cubic-bezier(0.3, 1.8, 0.5, 1);
  content: '';
}

a:hover::before {
  transform: scale(1.5);
}

.newest::before {
  background: var(--white);
}

@keyframes drop {
  from {
    transform: translateY(-460px);
  }
}

time {
  position: absolute;
  top: calc(100% + 14px);
  font-size: 17px;
  font-weight: 600;
  line-height: 1.2;
  white-space: nowrap;
}

/* The last day's label ends where the ground does. */
.day:nth-last-child(2) time {
  right: 0;
}

.dog {
  position: absolute;
  right: calc(var(--after) * var(--day) + 0.1 * var(--day));
  bottom: calc(var(--up) * var(--step));
  width: calc(2.8 * var(--day));
}

@media (max-width: 760px) {
  .chart {
    --days: var(--narrow);
  }

  .older {
    display: none;
  }

  .older + .day:not(.older) time {
    left: 0;
  }
}
</style>
