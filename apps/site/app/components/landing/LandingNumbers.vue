<script setup lang="ts">
import { site } from '#shared/site'
</script>

<template>
  <section class="numbers clip">
    <div class="wrap section">
      <h2 class="display">Kitman builds Kitman<BallDot /></h2>
      <dl>
        <div><dt>builds fetched</dt><dd>434</dd></div>
        <div><dt>merges it landed itself</dt><dd>157</dd></div>
        <div>
          <dt><a :href="`${site.repo}/tags`">versions shipped</a></dt>
          <dd>193</dd>
        </div>
      </dl>
      <p>Counted on 26 December 2026. Runs since 2 November, public versions since 28 November.</p>
    </div>
  </section>
</template>

<style scoped>
.numbers {
  background: var(--butter);
}

h2 {
  margin-bottom: clamp(32px, 4vw, 52px);
  font-size: clamp(34px, 4vw, 52px);
  letter-spacing: -0.035em;
}

dl {
  display: flex;
  flex-wrap: wrap;
  gap: 36px 40px;
  margin: 0;
}

dl div {
  display: flex;
  flex: 1 1 240px;
  flex-direction: column-reverse;
  gap: 8px;
}

dt {
  font-size: 20px;
  font-weight: 600;
}

dt a {
  color: var(--ink);
}

dd {
  margin: 0;
  font-family: var(--display);
  font-size: clamp(76px, 10vw, 140px);
  font-weight: 900;
  line-height: 0.84;
  letter-spacing: -0.05em;
}

p {
  margin-top: 34px;
  font-size: 16px;
  font-weight: 500;
}
</style>
