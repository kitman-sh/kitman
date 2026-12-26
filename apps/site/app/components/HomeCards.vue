<script setup lang="ts">
import { site } from '#shared/site'

/** Where Kitman can live: on your own server today, and with us soon. */
const { heading = 'h2' } = defineProps<{ readonly heading?: 'h2' | 'h3' }>()

const yours = ['Your whole team', 'Every Loop and Kit', 'Your database, your storage'] as const

const ours = ['Nothing to set up', 'Every Loop and Kit', 'Agents still run on your machines'] as const
</script>

<template>
  <div class="two">
    <article class="yours on-ink">
      <component :is="heading" class="name">On your own server</component>
      <p class="display price">Free</p>
      <p class="when">Today. One Compose file starts it.</p>
      <div class="yard" aria-hidden="true">
        <KitmanKennel roof="var(--mint)">
          <g class="peek">
            <circle cx="103" cy="158" r="7" fill="var(--white)" />
            <circle cx="129" cy="158" r="7" fill="var(--white)" />
          </g>
        </KitmanKennel>
        <i class="toy" />
      </div>
      <ul class="quiet-list">
        <li v-for="point in yours" :key="point"><span><SiteIcon name="check" :size="16" :weight="3.6" /></span>{{ point }}</li>
      </ul>
      <NuxtLink to="/docs/run/self-hosting" class="button button-butter">Host it yourself<SiteIcon name="arrow" /></NuxtLink>
    </article>
    <article class="ours">
      <component :is="heading" class="name">Hosted by us</component>
      <p class="display price">Soon</p>
      <p class="when">We’re building it. No date or price yet.</p>
      <div class="yard" aria-hidden="true">
        <SoonKennel />
        <KitmanDog class="wag-slow" asleep ground="var(--white)" tip="var(--butter)" />
      </div>
      <ul class="quiet-list">
        <li v-for="point in ours" :key="point"><span><SiteIcon name="check" :size="16" :weight="3.6" /></span>{{ point }}</li>
      </ul>
      <a :href="site.repo" class="button button-grey">Follow along on GitHub<SiteIcon name="arrow" /></a>
    </article>
  </div>
</template>

<style scoped>
.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(440px, 100%), 1fr));
  gap: 18px;
}

article {
  --side: clamp(24px, 3vw, 40px);

  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: 36px var(--side);
  overflow: hidden;
  border-radius: 38px;
}

.ours {
  background: var(--white);
}

.yours {
  background: var(--ink);
  color: var(--white);
}

.name {
  font-family: var(--display);
  font-size: 26px;
  font-weight: 800;
  line-height: 1.2;
  letter-spacing: -0.02em;
}

.price {
  margin-top: 8px;
  font-size: clamp(76px, 9vw, 132px);
  line-height: 0.88;
  letter-spacing: -0.052em;
}

.when {
  margin-top: 14px;
  font-size: 21px;
  font-weight: 500;
  line-height: 1.35;
}

.yard {
  position: relative;
  height: 212px;
  margin: 22px calc(-1 * var(--side)) 30px;
}

.yard::before {
  position: absolute;
  inset: auto 0 0;
  height: 44px;
  background: var(--butter);
  content: '';
}

.yours .yard::before {
  background: var(--leaf);
}

.yard .dog {
  position: absolute;
  right: 5%;
  bottom: 18px;
  width: min(172px, 37%);
}

.kennel {
  position: absolute;
  bottom: 20px;
  left: min(12%, calc(50% - 140px));
  width: min(208px, 50%);
}

.toy {
  position: absolute;
  right: 13%;
  bottom: 24px;
  width: 54px;
  height: 54px;
  border-radius: 50%;
  background: var(--ball);
  animation: toy 2.2s infinite;
}

@keyframes toy {
  0%,
  100% {
    transform: translateY(0) scale(1.1, 0.88);
    animation-timing-function: cubic-bezier(0.2, 0.7, 0.4, 1);
  }

  48% {
    transform: translateY(-92px) scale(0.98, 1.03);
    animation-timing-function: cubic-bezier(0.6, 0, 0.8, 0.3);
  }
}

.peek {
  transform-box: fill-box;
  transform-origin: 50% 50%;
  animation: peek 4.6s infinite;
}

@keyframes peek {
  0%,
  42%,
  48%,
  90%,
  96%,
  100% {
    transform: none;
  }

  45%,
  93% {
    transform: scaleY(0.08);
  }
}

ul {
  display: flex;
  flex-direction: column;
  gap: 13px;
  margin-bottom: 32px;
}

li {
  display: flex;
  gap: 12px;
  font-size: 20px;
  font-weight: 500;
  line-height: 1.35;
}

li span {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  margin-top: 1px;
  border-radius: 50%;
  background: var(--ball);
  color: var(--ink);
}

.button {
  min-height: 62px;
  margin-top: auto;
  border-radius: 19px;
  font-size: 21px;
}
</style>
