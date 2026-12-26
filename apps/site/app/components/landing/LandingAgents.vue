<script setup lang="ts">
const bowls = [
  { name: 'Claude Code', bowl: 'var(--mint)', food: 'var(--leaf)' },
  { name: 'Codex', bowl: 'var(--butter)', food: 'var(--ball)' },
  { name: 'Pi', bowl: '#ffb3a3', food: 'var(--ink)' },
  { name: 'OpenCode', bowl: 'var(--mint)', food: 'var(--leaf)' },
  { name: 'Antigravity', bowl: 'var(--butter)', food: 'var(--ball)' }
] as const

const kibble = [
  [62, 30],
  [84, 25],
  [106, 28],
  [128, 25],
  [146, 31],
  [74, 14],
  [96, 11],
  [118, 13],
  [136, 16],
  [88, 0],
  [110, -2]
] as const
</script>

<template>
  <section class="clip">
    <div class="wrap section stack">
      <h2 class="display">Bring your own agent<BallDot /></h2>
      <ul class="quiet-list">
        <li v-for="{ name, bowl, food } in bowls" :key="name">
          <svg viewBox="0 -14 200 106" aria-hidden="true">
            <circle v-for="[x, y] in kibble" :key="x" :cx="x" :cy="y" r="13" :fill="food" />
            <path d="M20 34h160l19 47a8 8 0 0 1-7.4 11H8.4A8 8 0 0 1 1 81z" :fill="bowl" />
            <rect x="10" y="30" width="180" height="13" rx="6.5" fill="var(--ink)" />
          </svg>
          <b>{{ name }}</b>
        </li>
      </ul>
      <p>
        Works with GitHub and GitLab, on Linux and macOS.
        <small>Codex and Antigravity don’t run in the default sandbox yet.</small>
      </p>
    </div>
  </section>
</template>

<style scoped>
.stack {
  align-items: center;
  gap: 40px;
  text-align: center;
}

h2 {
  font-size: clamp(42px, 6vw, 78px);
}

ul {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 26px 20px;
  width: 100%;
}

li {
  flex: 1 1 146px;
  max-width: 200px;
}

svg {
  width: 100%;
}

b {
  display: block;
  min-height: 38px;
  margin-top: -40px;
  font-family: var(--display);
  font-size: clamp(17px, 1.6vw, 20px);
  font-weight: 800;
  letter-spacing: -0.015em;
}

p {
  font-size: 19px;
  font-weight: 500;
  text-wrap: balance;
}

small {
  display: block;
  font-size: 16.5px;
}
</style>
