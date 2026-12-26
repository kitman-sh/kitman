<script setup lang="ts">
const tricks = [
  { trick: 'Dig', loop: 'Research', field: 'mint' },
  { trick: 'Guard', loop: 'Firewatch', field: 'blush' },
  { trick: 'Groom', loop: 'Tidy', field: 'butter' },
  { trick: 'Race', loop: 'Hillclimb', field: 'ink' },
  { trick: 'Herd', loop: 'Sweep', field: 'ink' },
  { trick: 'Roll over', loop: 'Revert', field: 'butter' },
  { trick: 'Sniff', loop: 'Review', field: 'blush' },
  { trick: 'Dream', loop: 'Hindsight', field: 'mint' }
] as const
</script>

<template>
  <section class="clip">
    <div class="wrap section">
      <div class="lead">
        <h2 class="display headline">Good dog<BallDot /></h2>
        <p class="says">It does tricks, and a trick is a Loop. It’s always “it”.</p>
      </div>
      <ul class="quiet-list">
        <li v-for="{ trick, loop, field } in tricks" :key="loop" :class="field">
          <TrickScene :loop="loop" :field="field" />
          <p>
            <b class="display">{{ trick }}<BallDot /></b>
            <code>{{ loop }}</code>
          </p>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: 18px;
  margin-top: clamp(30px, 4vw, 52px);
}

li {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 28px;
}

p:not(.says) {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding: 18px 22px 22px;
}

b {
  font-size: 32px;
}

code {
  font: 600 15px/1.4 var(--code);
}

.mint {
  background: var(--mint);
}

.blush {
  background: var(--blush);
}

.butter {
  background: var(--butter);
}

.ink {
  background: var(--ink);
  color: var(--white);
}
@media (max-width: 760px) {
  ul {
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }

  /* The scenes are drawn for a wider card. */
  li > :first-child {
    zoom: 0.62;
  }

  p:not(.says) {
    flex-direction: column;
    gap: 6px;
    padding: 14px 16px 16px;
  }

  b {
    font-size: 25px;
  }
}
</style>
