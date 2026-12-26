<script setup lang="ts">
import { vibeStory } from '#shared/compare'
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">What happened in 2026<BallDot /></h2>
      <ol class="quiet-list">
        <li v-for="{ day, text, source, from } in vibeStory" :key="day">
          <b class="display">{{ day }}</b>
          <p>{{ text }}</p>
          <a :href="source">{{ from }}</a>
        </li>
      </ol>
    </div>
  </section>
</template>

<style scoped>
/* What to do about it follows. */
.section {
  padding-bottom: 0;
}

ol {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(300px, 100%), 1fr));
  gap: 18px;
  margin-top: clamp(30px, 4vw, 52px);
}

li {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 28px;
  border-radius: 28px;
  background: var(--grey);
}

b {
  font-size: 32px;
}

p {
  font-size: 20px;
  font-weight: 500;
  line-height: 1.4;
}

a {
  margin-top: auto;
  font-weight: 600;
}
</style>
