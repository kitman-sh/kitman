<script setup lang="ts">
const fields = [
  { name: 'Mint, first choice', field: 'mint', ink: 'ink' },
  { name: 'Butter', field: 'butter', ink: 'ink' },
  { name: 'Ball: the dot goes white', field: 'ball', ink: 'ink', dot: 'white' },
  { name: 'Ink', field: 'ink', ink: 'white' },
  { name: 'White', field: 'white', ink: 'ink' },
  { name: 'One ink, for stamps', field: 'line', ink: 'ink', dot: 'ink' }
]
</script>

<template>
  <section>
    <div class="wrap section">
      <h2 class="display headline">Pick a field<BallDot /></h2>
      <ul class="quiet-list">
        <li
          v-for="{ name, field, ink, dot } in fields"
          :key="field"
          :style="{ background: `var(--${field})`, color: `var(--${ink})` }"
        >
          <KitmanWordmark :height="62" :style="{ '--ball': dot && `var(--${dot})` }" />
          <span>{{ name }}</span>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
section {
  background: var(--grey);
}

ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(330px, 100%), 1fr));
  gap: 18px;
  margin-top: clamp(30px, 4vw, 52px);
}

li {
  display: grid;
  gap: 34px;
  justify-items: center;
  padding: 62px 22px 20px;
  border-radius: 28px;
}

.wordmark {
  max-width: 100%;
}

li span {
  justify-self: start;
  font: 600 15px/1.5 var(--code);
}
@media (max-width: 760px) {
  ul {
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  li {
    gap: 22px;
    align-content: space-between;
    padding: 34px 14px 14px;
    border-radius: 22px;
  }

  .wordmark {
    height: auto;
  }

  li span {
    font-size: 14px;
  }
}
</style>
