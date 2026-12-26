<script setup lang="ts">
const { code } = defineProps<{ readonly code: number }>()

const again = () => window.location.reload()
</script>

<template>
  <div class="yard">
    <div class="wrap">
      <SiteHeader />
      <h1 class="display">That broke<BallDot /></h1>
      <p>It’s us, not you. Try once more.</p>
      <div class="ways">
        <button type="button" class="button" @click="again">Try again</button>
        <a href="/" class="button button-white">Take me home</a>
      </div>
    </div>
    <LostFence />
    <div class="grass" aria-hidden="true" />
    <div class="sign" aria-hidden="true">{{ code }}</div>
    <KitmanDog class="wag-slow blink" ground="var(--butter)" />
  </div>
</template>

<style scoped>
.yard {
  position: relative;
  height: max(100svh, 700px);
  overflow: hidden;
  background: var(--blush);
}

h1 {
  margin-top: clamp(16px, 2.4vw, 34px);
  font-size: clamp(64px, 11.6vw, 172px);
  line-height: 0.84;
  letter-spacing: -0.052em;
}

p {
  margin-top: 26px;
  font-size: clamp(20px, 1.7vw, 24px);
  font-weight: 600;
  line-height: 1.35;
}

.ways {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-top: 24px;
}

.grass {
  position: absolute;
  inset: auto 0 0;
  height: 104px;
  background: var(--ground);
}

.sign {
  position: absolute;
  right: 9%;
  bottom: 150px;
  padding: 8px 18px;
  border-radius: 12px;
  background: var(--ink);
  color: var(--butter);
  font-family: var(--display);
  font-size: clamp(32px, 3vw, 42px);
  font-weight: 900;
  line-height: 1.2;
  letter-spacing: -0.02em;
  transform: rotate(-3deg);
}

.yard > .dog {
  position: absolute;
  bottom: 42px;
  left: 14%;
  width: clamp(150px, 16vw, 230px);
}
</style>
