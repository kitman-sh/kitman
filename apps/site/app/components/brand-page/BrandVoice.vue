<script setup lang="ts">
const lines = [
  { says: 'Fetched #482.', never: 'Your pull request was generated successfully!' },
  { says: 'Postgres or Redis?', never: 'Please provide further clarification.' },
  { says: 'Stuck. I need a key.', never: 'An unexpected error has occurred.' },
  { says: 'Nothing needs you.', never: 'You’re all caught up! Great job!' }
] as const
</script>

<template>
  <section class="clip">
    <div class="wrap section">
      <h2 class="display headline">Bark less<BallDot /></h2>
      <ul class="quiet-list">
        <li v-for="{ says, never } in lines" :key="says">
          <p>{{ says }}</p>
          <s><span class="sr-only">Not: </span>{{ never }}</s>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--mint);
}

ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(440px, 100%), 1fr));
  gap: 34px 26px;
  margin-top: clamp(30px, 4vw, 52px);
}

p {
  width: fit-content;
  margin-bottom: 10px;
  padding: 16px 26px 18px;
  border-radius: 28px 28px 28px 8px;
  background: var(--white);
  font: 800 clamp(28px, 3vw, 40px) / 1.05 var(--display);
  letter-spacing: -0.025em;
}

s {
  display: block;
  padding-left: 26px;
  font-weight: 500;
  text-decoration-thickness: 2px;
}
</style>
