<script setup lang="ts">
import { site } from '#shared/site'

const cloud = ['Your whole team', 'Every Loop and Kit', 'Agents run on your machines'] as const

const hosted = ['The same app', 'Your database, your storage', 'One Docker Compose file to try it'] as const
</script>

<template>
  <section class="plans clip">
    <div class="wrap">
      <SiteHeader />
      <h1 class="display">Free to a<br />good home<BallDot /></h1>
      <div class="two">
        <article class="cloud">
          <h2>Cloud</h2>
          <p class="display price">Free</p>
          <p class="when">While we’re in beta.</p>
          <div class="yard" aria-hidden="true">
            <KitmanDog class="wag blink" ground="var(--white)" tip="var(--butter)" />
            <i class="toy" />
          </div>
          <ul class="quiet-list">
            <li v-for="point in cloud" :key="point"><span><SiteIcon name="check" :size="16" :weight="3.6" /></span>{{ point }}</li>
          </ul>
          <a :href="site.app" class="button">Start free<SiteIcon name="arrow" /></a>
        </article>
        <article class="hosted on-ink">
          <h2>Self-hosted</h2>
          <p class="display price">Free</p>
          <p class="when">On your own server.</p>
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
            <li v-for="point in hosted" :key="point"><span><SiteIcon name="check" :size="16" :weight="3.6" /></span>{{ point }}</li>
          </ul>
          <NuxtLink to="/docs/run/self-hosting" class="button button-butter">Read the guide<SiteIcon name="arrow" /></NuxtLink>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.plans {
  background: var(--mint);
}

h1 {
  margin-top: 26px;
  font-size: clamp(64px, 10vw, 142px);
  line-height: 0.86;
  letter-spacing: -0.048em;
}

.two {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(440px, 100%), 1fr));
  gap: 18px;
  padding-block: 44px clamp(52px, 7vw, 92px);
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

.cloud {
  background: var(--white);
}

.hosted {
  background: var(--ink);
  color: var(--white);
}

h2 {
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

.hosted .yard::before {
  background: var(--leaf);
}

.yard .dog {
  position: absolute;
  bottom: 22px;
  left: 9%;
  width: 224px;
}

.kennel {
  position: absolute;
  bottom: 20px;
  left: 12%;
  width: 208px;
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

.hosted .toy {
  animation-delay: -1.1s;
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
