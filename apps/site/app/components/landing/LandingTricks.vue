<script setup lang="ts">
/** Each trick is a Loop. */
const tricks = [
  { trick: 'Dig', loop: 'Research', says: 'Answers a question, with sources.', field: 'mint' },
  { trick: 'Guard', loop: 'Firewatch', says: 'An alert fires. It finds the cause and offers the fix.', field: 'blush' },
  { trick: 'Groom', loop: 'Tidy', says: 'Finds the cleanup worth most. Say so, and it’s done.', field: 'butter' },
  { trick: 'Race', loop: 'Hillclimb', says: 'Makes a number better, one proven step at a time.', field: 'ink' },
  { trick: 'Herd', loop: 'Sweep', says: 'Rounds up dependency updates into one pull request.', field: 'ink' },
  { trick: 'Roll over', loop: 'Revert', says: 'Takes a merged change back out.', field: 'butter' },
  { trick: 'Sniff', loop: 'Review', says: 'Two reviewers read a change and write one review.', field: 'blush' },
  { trick: 'Dream', loop: 'Hindsight', says: 'Sleeps on last week’s runs. Wakes up with lessons.', field: 'mint' }
] as const
</script>

<template>
  <section class="clip">
    <div class="wrap section">
      <div class="lead">
        <h2 class="display headline">It knows more tricks<BallDot /></h2>
        <div class="stack side">
          <p class="says">Each one is a <b>Loop</b>. Start it by hand, on a schedule, or from an alert.</p>
          <NuxtLink to="/docs/loops" class="more">All its Loops<SiteIcon name="arrow" /></NuxtLink>
        </div>
      </div>
      <ul class="quiet-list tricks">
        <li v-for="{ trick, loop, says, field } in tricks" :key="loop" :class="field">
          <TrickScene :loop="loop" :field="field" />
          <div class="words">
            <h3 class="display">{{ trick }}<BallDot /></h3>
            <code>{{ loop }}</code>
            <p>{{ says }}</p>
          </div>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.side {
  flex: 1 1 300px;
  max-width: 400px;
  gap: 6px;
}

.side .says {
  font-size: 21px;
}

.tricks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
  gap: 18px;
  margin-top: clamp(34px, 4vw, 56px);
}

li {
  display: flex;
  flex-direction: column;
  min-height: 340px;
  overflow: hidden;
  border-radius: 26px;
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

.words {
  display: grid;
  flex: 1;
  grid-template-columns: 1fr auto;
  align-content: start;
  align-items: baseline;
  gap: 8px 10px;
  padding: 18px 22px 24px;
}

h3 {
  font-size: 34px;
  line-height: 1;
  letter-spacing: -0.03em;
}

.words code {
  font: 700 13px var(--code);
}

.words p {
  grid-column: 1 / -1;
  font-size: 17px;
  font-weight: 500;
  line-height: 1.38;
  text-wrap: pretty;
}

@media (max-width: 760px) {
  .tricks {
    display: flex;
    gap: 14px;
    margin-inline: -20px;
    padding: 0 20px 14px;
    overflow-x: auto;
    scroll-snap-type: x mandatory;
  }

  li {
    flex: 0 0 74%;
    scroll-snap-align: center;
  }
}
</style>
