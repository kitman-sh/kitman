<script setup lang="ts">
type Token = readonly [text: string, kind?: 'keyword' | 'call' | 'string' | 'quiet']

/** A Loop's middle. The docs' first Loop is this one, whole. */
const code: readonly (readonly Token[])[] = [
  [['const', 'keyword'], [' fixed '], ['= ', 'quiet'], ['yield* ', 'keyword'], ['implementer', 'call'], ['('], ["'fix'", 'string'], [', { prompt, output: Fixed })']],
  [['const', 'keyword'], [' verdict '], ['= ', 'quiet'], ['yield* ', 'keyword'], ['reviewer', 'call'], ['('], ["'review'", 'string'], [', {']],
  [['  prompt: fixed.summary,']],
  [['  output: Verdict']],
  [['})']],
  [['']],
  [['const', 'keyword'], [' answer '], ['= ', 'quiet'], ['yield* ', 'keyword'], ['ask', 'call'], ['('], ["'approve'", 'string'], [', {']],
  [['  prompt: '], ["'Merge it?'", 'string'], [',']],
  [['  options: ['], ["'Merge'", 'string'], [', '], ["'Wait'", 'string'], ['],']],
  [['  recommended: verdict.approve ? '], ["'Merge'", 'string'], [' : '], ["'Wait'", 'string']],
  [['})']]
]

const steps = [
  { name: 'fix', who: 'an agent' },
  { name: 'review', who: 'another agent' },
  { name: 'approve', who: 'you' }
] as const

const command = 'kitman loop fork tidy acme-tidy'
</script>

<template>
  <section class="teach clip">
    <div class="wrap section">
      <div class="lead">
        <h2 class="display headline">Teach it yours<BallDot /></h2>
        <div class="stack side">
          <p class="says">A Loop is plain TypeScript. Fork one, or write your own.</p>
          <NuxtLink to="/docs/teach/first-loop" class="more">Your first Loop<SiteIcon name="arrow" /></NuxtLink>
        </div>
      </div>
      <div class="show">
        <div class="code on-ink">
          <pre tabindex="0"><code><template v-for="(tokens, row) in code" :key="row"><span v-for="([text, kind], index) in tokens" :key="index" :class="kind">{{ text }}</span>{{ '\n' }}</template></code></pre>
          <div class="command">
            <code>{{ command }}</code>
            <CopyButton :text="command" />
          </div>
        </div>
        <div class="walk">
          <div class="walker" aria-hidden="true">
            <div class="step"><KitmanDog class="wag blink" /></div>
          </div>
          <ol class="quiet-list">
            <li v-for="(step, index) in steps" :key="step.name" :style="{ animationDelay: `${index * 1.9 - 0.1}s` }">
              <b>{{ step.name }}</b>{{ step.who }}
            </li>
          </ol>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.teach {
  background: var(--mint);
}

.side {
  flex: 0 1 420px;
  gap: 6px;
}

.side .says {
  font-size: 21px;
}

.show {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 36px clamp(28px, 4vw, 48px);
  margin-top: clamp(34px, 4vw, 56px);
}

.code {
  flex: 999 1 560px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  border-radius: 26px;
  background: var(--ink);
  color: var(--white);
}

pre {
  overflow-x: auto;
  padding: 26px 28px;
  font: 500 14.5px/1.75 var(--code);
}

pre code {
  font: inherit;
}

.keyword {
  color: #ff9c87;
}

.call {
  color: var(--mint);
}

.string {
  color: var(--butter);
}

.quiet {
  color: #a9b4c6;
}

.command {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px 10px 28px;
  background: var(--night);
}

.command code {
  overflow-x: auto;
  font: 500 15px var(--code);
  white-space: nowrap;
}

.walk {
  position: relative;
  flex: 1 1 340px;
  min-width: 0;
  padding-left: 112px;
}

ol {
  display: flex;
  flex-direction: column;
  gap: 30px;
}

li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  height: 92px;
  padding-inline: 22px;
  border-radius: 20px;
  background: var(--white);
  font-size: 16px;
  font-weight: 600;
  white-space: nowrap;
  animation: arrive 6s infinite;
}

li:last-child {
  background: var(--butter);
}

li b {
  font-family: var(--display);
  font-size: 25px;
  font-weight: 800;
  letter-spacing: -0.02em;
}

@keyframes arrive {
  0%,
  2%,
  9%,
  100% {
    transform: none;
  }

  5% {
    transform: scale(1.06);
  }
}

.walker {
  position: absolute;
  top: 14px;
  left: 0;
  animation: walk 6s infinite cubic-bezier(0.5, 0, 0.4, 1);
}

.walker .dog {
  width: 100px;
}

@keyframes walk {
  0%,
  14%,
  100% {
    transform: translateY(0);
  }

  30%,
  46% {
    transform: translateY(122px);
  }

  62%,
  92% {
    transform: translateY(244px);
  }
}

.step {
  transform-origin: 50% 100%;
  animation: step 6s infinite;
}

@keyframes step {
  0%,
  14%,
  30%,
  46%,
  62%,
  92%,
  100% {
    transform: none;
  }

  22%,
  54% {
    transform: translateX(-16px) rotate(12deg);
  }

  96% {
    transform: translateX(-22px) rotate(-12deg);
  }
}
</style>
