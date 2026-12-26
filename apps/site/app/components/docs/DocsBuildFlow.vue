<script setup lang="ts">
const steps = [
  { name: 'Write', what: 'on a branch' },
  { name: 'Check', what: 'your tests' },
  { name: 'Review', what: 'two readers' },
  { name: 'Open', what: 'pull request' },
  { name: 'Merge', what: 'you say so' }
] as const
</script>

<template>
  <figure>
    <div class="flow" aria-hidden="true">
      <p>Fix it, up to 3 rounds</p>
      <svg class="back" viewBox="0 0 100 40" preserveAspectRatio="none"><path d="M97 40V6H3v26" /></svg>
      <ol class="quiet-list">
        <li v-for="step in steps" :key="step.name"><b>{{ step.name }}</b>{{ step.what }}</li>
      </ol>
      <i class="ball" />
    </div>
    <figcaption><slot /></figcaption>
  </figure>
</template>

<style scoped>
.flow {
  position: relative;
  padding: 88px 24px 28px;
  border-radius: 24px;
  background: var(--butter);
}

.flow p {
  position: absolute;
  top: 18px;
  left: 0;
  width: 60%;
  padding-inline: 24px 0;
  font-size: 15px;
  font-weight: 700;
  text-align: center;
}

.back {
  position: absolute;
  top: 48px;
  left: calc(24px + (100% - 48px) * 0.1);
  width: calc((100% - 48px) * 0.4);
  height: 38px;
}

.back path {
  fill: none;
  stroke: var(--ink);
  stroke-width: 3;
  vector-effect: non-scaling-stroke;
}

.flow ol {
  position: relative;
  z-index: 1;
  display: flex;
  gap: clamp(8px, 2.6vw, 30px);
  padding: 0;
}

li {
  position: relative;
  display: flex;
  flex: 1 1 0;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: 78px;
  border-radius: 16px;
  background: var(--white);
  font-size: 13.5px;
  line-height: 1.25;
  text-align: center;
}

li:last-child {
  background: var(--mint);
}

li + li::before {
  position: absolute;
  right: 100%;
  width: clamp(8px, 2.6vw, 30px);
  height: 3px;
  background: var(--ink);
  content: '';
}

li b {
  font-family: var(--display);
  font-size: clamp(14px, 2.2vw, 20px);
  font-weight: 800;
}

.ball {
  position: absolute;
  bottom: 56px;
  left: calc(24px + (100% - 48px) * 0.1);
  width: 22px;
  height: 22px;
  margin-left: -11px;
  border-radius: 50%;
  background: var(--ball);
  animation: through 7s cubic-bezier(0.5, 0, 0.5, 1) infinite;
}

@keyframes through {
  0%,
  6% {
    left: calc(24px + (100% - 48px) * 0.1);
  }

  18%,
  22% {
    left: calc(24px + (100% - 48px) * 0.3);
  }

  34%,
  40% {
    left: calc(24px + (100% - 48px) * 0.5);
  }

  54%,
  58% {
    left: calc(24px + (100% - 48px) * 0.7);
  }

  72%,
  100% {
    left: calc(24px + (100% - 48px) * 0.9);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ball {
    display: none;
  }
}

figcaption {
  display: grid;
  gap: 12px;
  margin-top: 16px;
}

@media (max-width: 560px) {
  .flow {
    padding-inline: 12px;
  }

  li {
    font-size: 0;
  }
}
</style>
