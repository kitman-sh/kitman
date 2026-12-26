<script setup lang="ts">
const steps = [
  { title: 'Start', says: 'You get a sample Loop with its test.', command: 'kitman init --kit acme-kit' },
  {
    title: 'Share it at work',
    says: 'Deploy it from its repository, by hand or from CI.',
    command: 'kitman deploy'
  },
  {
    title: 'Share it with everyone',
    says: 'Publish to npm. Others add it by name.',
    command: 'kitman kit add acme-kit'
  }
] as const
</script>

<template>
  <section class="make on-ink clip">
    <div class="wrap section">
      <h2 class="display headline">Pack your own<BallDot /></h2>
      <ol class="quiet-list">
        <li v-for="(step, index) in steps" :key="step.title">
          <span class="number" aria-hidden="true">{{ index + 1 }}</span>
          <h3>{{ step.title }}</h3>
          <p>{{ step.says }}</p>
          <div class="command">
            <code tabindex="0">{{ step.command }}</code>
            <CopyButton :text="step.command" />
          </div>
        </li>
      </ol>
      <NuxtLink to="/docs/teach/publish" class="more">Publish a Kit, step by step<SiteIcon name="arrow" /></NuxtLink>
    </div>
  </section>
</template>

<style scoped>
.make {
  background: var(--ink);
  color: var(--white);
}

ol {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
  gap: 40px 26px;
  margin-top: clamp(30px, 4vw, 48px);
}

li {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-width: 0;
}

.number {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: var(--ball);
  color: var(--ink);
  font-family: var(--display);
  font-size: 28px;
  font-weight: 900;
}

h3 {
  font-family: var(--display);
  font-size: 29px;
  font-weight: 800;
  line-height: 1.1;
  letter-spacing: -0.025em;
}

p {
  font-size: 18px;
  font-weight: 500;
  line-height: 1.4;
}

.command {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: auto;
  padding: 8px 8px 8px 18px;
  border-radius: 17px;
  background: var(--night);
}

.command code {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  font: 500 15px var(--code);
  white-space: nowrap;
}

.more {
  margin-top: 34px;
}
</style>
