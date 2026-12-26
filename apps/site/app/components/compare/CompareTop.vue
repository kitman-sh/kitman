<script setup lang="ts">
import { checkedOn } from '#shared/compare'

const { title, says } = defineProps<{ readonly title: string; readonly says: string }>()
</script>

<template>
  <section class="clip">
    <div class="wrap">
      <SiteHeader />
      <div class="words">
        <h1 class="display">{{ title }}<BallDot /></h1>
        <p class="says">{{ says }}</p>
        <p class="checked">Checked on {{ checkedOn }}. Every claim links to its source.</p>
      </div>
    </div>
    <div class="yard" aria-hidden="true"><slot /></div>
  </section>
</template>

<style scoped>
section {
  background: var(--mint);
}

.words {
  display: grid;
  gap: clamp(18px, 2.4vw, 28px);
  padding-block: clamp(30px, 5vw, 68px) clamp(40px, 5vw, 64px);
}

h1 {
  max-width: 11em;
  font-size: clamp(46px, 7.6vw, 104px);
}

.says {
  max-width: 24em;
}

.checked {
  font-size: 16px;
}

/* What the slot draws stands on the grass. */
.yard {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  padding-inline: 20px;
  background: linear-gradient(var(--mint) calc(100% - 56px), var(--ground) calc(100% - 56px));
  padding-bottom: 34px;
}
</style>
