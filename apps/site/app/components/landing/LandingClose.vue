<script setup lang="ts">
import { site } from '#shared/site'
</script>

<template>
  <section class="close clip">
    <div class="wrap stack">
      <h2 class="display">Go on.<br />Throw something<BallDot /></h2>
      <a :href="site.app" class="button">Get started</a>
      <p>Free while in beta. Bring your own agents.</p>
      <KitmanDog class="wag blink" />
    </div>
  </section>
</template>

<style scoped>
.close {
  background: var(--mint);
}

.stack {
  align-items: center;
  gap: 28px;
  padding-top: clamp(70px, 9vw, 124px);
  text-align: center;
}

h2 {
  font-size: clamp(58px, 11vw, 148px);
  line-height: 0.88;
  letter-spacing: -0.045em;
}

.button {
  min-height: 64px;
  padding-inline: 34px;
  border-radius: 18px;
  font-size: 24px;
}

p {
  font-weight: 500;
}

.dog {
  width: 230px;
  margin-top: 26px;
  margin-bottom: -4px;
}
</style>
