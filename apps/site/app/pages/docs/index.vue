<script setup lang="ts">
import { docsGroups } from '#shared/docs'
import { site } from '#shared/site'

definePageMeta({ layout: 'docs' })

usePage({
  title: 'Kitman docs',
  description: 'Short guides: your first pull request, every Loop, your own Kits, and running it yourself.',
  markdown: '/docs.md'
})

const { words, hits, chosen, looking, lost, list, box, move, go } = useDocsSearch(4)

const asks = [
  { text: 'First fetch', query: 'first fetch' },
  { text: 'Sandbox', query: 'sandbox' },
  { text: 'Self-hosting', query: 'self-hosting' },
  { text: 'Write a Loop', query: 'your first loop' }
] as const

/** Kitman stands above the box and follows its nose along what you type. */
const along = computed(() => `${Math.min(76, 5 + words.value.length * 2)}%`)

const cards = [
  { group: 'Start', says: 'First pull request, today.', scene: 'start', from: 1 },
  { group: 'Use it', says: 'Tasks in, pull requests out.', scene: 'use', from: 0 },
  { group: 'Teach it', says: 'Your steps, in TypeScript.', scene: 'teach', from: 0 },
  { group: 'Run it', says: 'Your machine, your rules.', scene: 'run', from: 0 }
].flatMap(card => {
  const group = docsGroups.find(({ title }) => title === card.group)

  return group === undefined
    ? []
    : [{ ...card, color: group.color, pages: group.pages.slice(card.from, card.from + 3) }]
})

const commands = ['kitman docs search "sandbox"', 'kitman docs read loops/build', `curl ${site.url}/llms.txt`] as const
</script>

<template>
  <div>
    <section class="nose">
      <div class="wrap">
        <h1 class="display">Sniff it out<BallDot /></h1>
        <div class="box">
          <div class="walk" aria-hidden="true" :style="{ left: along }">
            <KitmanDog :class="['wag', 'blink', { sniffing: looking }]" ground="var(--mint)" />
          </div>
          <input
            v-model="words"
            v-bind="box"
            aria-label="Search the docs"
            placeholder="Search the docs"
            @keydown.down.prevent="move(1)"
            @keydown.up.prevent="move(-1)"
            @keydown.enter.prevent="go()"
          />
        </div>
        <div class="under">
          <DocsHits v-if="looking" v-model:chosen="chosen" class="hits" :hits="hits" :lost="lost" :list="list" @go="go" />
          <div v-else class="asks">
            <button v-for="ask in asks" :key="ask.text" type="button" @click="words = ask.query">{{ ask.text }}</button>
          </div>
        </div>
      </div>
    </section>

    <div class="wrap cards">
      <article v-for="card in cards" :key="card.group" :class="[card.color, { 'on-ink': card.color === 'ink' }]">
        <div class="scene" aria-hidden="true">
          <template v-if="card.scene === 'start'">
            <KitmanDog class="hopper wag" ground="var(--butter)" /><i class="drops" />
          </template>
          <KitmanDog v-else-if="card.scene === 'use'" class="wag blink holds" ground="var(--mint)">
            <g class="slip">
              <rect x="40" y="18" width="36" height="27" rx="4" fill="var(--white)" />
              <path d="M46 27h18M46 34h24" stroke="var(--ink)" stroke-width="3" stroke-linecap="round" />
            </g>
          </KitmanDog>
          <template v-else-if="card.scene === 'teach'">
            <KitmanDog class="jump wag" ground="var(--blush)" />
            <svg class="hoop" viewBox="0 0 90 120">
              <path d="M45 74v42M26 117h38" stroke="var(--ink)" stroke-width="7" stroke-linecap="round" />
              <circle cx="45" cy="40" r="33" fill="none" stroke="var(--ball)" stroke-width="9" />
            </svg>
          </template>
          <template v-else>
            <i class="star" /><i class="star" /><i class="star" />
            <KitmanKennel class="house" body="var(--mint)" roof="var(--white)">
              <g class="eyes"><circle cx="103" cy="164" r="6.5" /><circle cx="127" cy="164" r="6.5" /></g>
            </KitmanKennel>
          </template>
        </div>
        <div class="words">
          <h2>{{ card.group }}<BallDot /></h2>
          <p>{{ card.says }}</p>
          <NuxtLink v-for="page in card.pages" :key="page.path" :to="`/docs/${page.path}`">
            {{ page.text }}<SiteIcon name="chevron" :size="17" :weight="2.6" />
          </NuxtLink>
        </div>
      </article>
    </div>

    <section class="agents on-ink">
      <div class="wrap">
        <div class="say">
          <h2 class="display">Agents read these too<BallDot /></h2>
          <p>The same pages, in the terminal, over MCP, and as plain Markdown.</p>
        </div>
        <ul class="quiet-list">
          <li v-for="command in commands" :key="command">
            <code>{{ command }}</code><CopyButton :text="command" what="the command" />
          </li>
        </ul>
      </div>
    </section>
  </div>
</template>

<style scoped>
.nose {
  position: relative;
  background: var(--mint);
}

/* Grass. */
.nose::after {
  position: absolute;
  inset: auto 0 0;
  height: 34px;
  background: var(--ground);
  content: '';
}

.nose .wrap {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding-top: 34px;
}

h1 {
  font-size: clamp(56px, 9vw, 128px);
  text-align: center;
}

.box {
  position: relative;
  width: min(720px, 100%);
  margin-top: 132px;
}

.walk {
  position: absolute;
  bottom: calc(100% - 7px);
  width: 176px;
  transition: left 0.3s cubic-bezier(0.3, 1.4, 0.5, 1);
}

.sniffing {
  transform-origin: 50% 100%;
  animation: sniffing 0.3s ease-in-out infinite alternate;
}

@keyframes sniffing {
  from {
    transform: rotate(9deg);
  }

  to {
    transform: rotate(13deg) translateX(3px);
  }
}

input {
  position: relative;
  width: 100%;
  min-height: 78px;
  padding-inline: 28px;
  border: 0;
  border-radius: 26px;
  background: var(--white);
  font-family: var(--display);
  font-size: clamp(22px, 2.4vw, 27px);
  font-weight: 700;
  letter-spacing: -0.015em;
}

input::placeholder {
  color: var(--slate);
  opacity: 1;
}

.under {
  width: min(720px, 100%);
  min-height: 176px;
  padding: 14px 0 58px;
}

.asks {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}

.asks button {
  min-height: 46px;
  padding-inline: 18px;
  border: 0;
  border-radius: 15px;
  background: rgb(255 255 255 / 55%);
  font-size: 17px;
  font-weight: 600;
  transition:
    background 0.15s,
    transform 0.18s var(--bounce);
}

.asks button:hover {
  background: var(--white);
  transform: rotate(-1.5deg);
}

.hits {
  padding: 8px;
  border-radius: 26px;
  background: var(--white);
}

.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(262px, 100%), 1fr));
  gap: 16px;
  padding-block: clamp(48px, 5vw, 72px);
}

article {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 30px;
  transition: transform 0.28s var(--bounce);
}

article:hover {
  transform: translateY(-8px);
}

.butter {
  background: var(--butter);
}

.mint {
  background: var(--mint);
}

.blush {
  background: var(--blush);
}

.ink {
  background: var(--ink);
  color: var(--white);
}

.scene {
  position: relative;
  height: 190px;
  overflow: hidden;
}

.scene::before {
  position: absolute;
  inset: auto 0 0;
  height: 26px;
  background: var(--ground);
  content: '';
}

.butter .scene::before {
  background: var(--butter-ground);
}

.blush .scene::before {
  background: #f9bdb0;
}

.ink .scene::before {
  background: var(--leaf);
}

.scene > * {
  position: absolute;
  bottom: 14px;
}

.hopper {
  left: 18%;
  width: 134px;
  transform-origin: 50% 100%;
  animation: hopper 2.2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

@keyframes hopper {
  0%,
  42%,
  100% {
    transform: none;
  }

  50% {
    transform: scale(1.12, 0.86);
  }

  66% {
    transform: translateY(-34px) rotate(-7deg);
  }

  82% {
    transform: scale(1.12, 0.86);
  }

  90% {
    transform: none;
  }
}

.drops {
  bottom: 26px;
  left: 74%;
  width: 30px;
  height: 30px;
  border-radius: 50%;
  background: var(--ball);
  transform-origin: 50% 100%;
  animation: drops 2.2s cubic-bezier(0.3, 0, 0.7, 1) infinite;
}

@keyframes drops {
  0%,
  44%,
  76%,
  100% {
    transform: scale(1.2, 0.8);
  }

  22% {
    transform: translateY(-74px);
  }

  60% {
    transform: translateY(-30px);
  }
}

.holds {
  left: 10%;
  width: 134px;
}

.slip {
  transform-origin: 40px 32px;
  animation: slip 1.1s ease-in-out infinite alternate;
}

@keyframes slip {
  from {
    transform: rotate(-5deg);
  }

  to {
    transform: rotate(7deg);
  }
}

.jump {
  left: 9%;
  width: 126px;
  transform-origin: 50% 100%;
  animation: jump 2.4s cubic-bezier(0.4, 0, 0.6, 1) infinite;
}

@keyframes jump {
  0%,
  20%,
  100% {
    transform: none;
  }

  30% {
    transform: scale(1.14, 0.82);
  }

  58% {
    transform: translate(26px, -46px) rotate(-14deg);
  }

  84% {
    transform: scale(1.1, 0.88);
  }

  92% {
    transform: none;
  }
}

.scene > .hoop {
  right: 12%;
  bottom: 16px;
  width: 86px;
}

.house {
  left: 24%;
  width: 158px;
}

.eyes {
  fill: var(--white);
  animation: eyes 5s infinite;
}

@keyframes eyes {
  0%,
  30%,
  100% {
    transform: none;
  }

  36%,
  60% {
    transform: translateX(7px);
  }

  66%,
  92% {
    transform: translateX(-7px);
  }
}

.scene > .star {
  top: 26px;
  left: 14%;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--butter);
}

.scene > .star:nth-child(2) {
  top: 52px;
  left: 34%;
}

.scene > .star:nth-child(3) {
  top: 34px;
  left: 88%;
}

.words {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 4px;
  padding: 22px 26px 24px;
}

.words h2 {
  font-family: var(--display);
  font-size: 40px;
  font-weight: 900;
  line-height: 1;
  letter-spacing: -0.035em;
}

.words p {
  margin: 4px 0 8px;
  font-size: 18px;
  font-weight: 500;
}

.words a {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: 46px;
  border-top: 2px solid rgb(16 24 43 / 14%);
  color: inherit;
  font-size: 17px;
  font-weight: 600;
  text-decoration: none;
}

.words a:hover {
  text-decoration: underline;
  text-decoration-thickness: 3px;
}

.ink .words a {
  border-color: rgb(255 255 255 / 20%);
}

.agents {
  background: var(--ink);
  color: var(--white);
}

.agents .wrap {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(420px, 100%), 1fr));
  align-items: center;
  gap: 36px clamp(32px, 6vw, 84px);
  padding-block: clamp(48px, 6vw, 84px);
}

.say {
  display: grid;
  gap: 20px;
}

.say h2 {
  font-size: clamp(44px, 5.6vw, 76px);
}

.say p {
  max-width: 24em;
  font-size: 20px;
  font-weight: 500;
  line-height: 1.4;
}

.agents ul {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
}

.agents li {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 60px;
  padding: 8px 8px 8px 22px;
  border-radius: 18px;
  background: var(--night);
}

.agents code {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  font: 500 16.5px var(--code);
  white-space: nowrap;
}

.agents code::before {
  color: var(--mint);
  content: '$ ';
}
</style>
