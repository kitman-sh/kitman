<script setup lang="ts">
import type { DocsGroup, DocsPage } from '#shared/docs'
import type { TrickLoop } from '@kitman/brand/components/TrickScene.vue'

const { page, color } = defineProps<{ readonly page: DocsPage; readonly color: DocsGroup['color'] }>()

const scenes = new Map<string, TrickLoop>([
  ['loops/research', 'Research'],
  ['loops/firewatch', 'Firewatch'],
  ['loops/tidy', 'Tidy'],
  ['loops/hillclimb', 'Hillclimb'],
  ['loops/sweep', 'Sweep'],
  ['loops/revert', 'Revert'],
  ['loops/review', 'Review'],
  ['loops/hindsight', 'Hindsight']
])

const scene = computed(() => scenes.get(page.path))

const field = computed(() => (color === 'grey' ? 'mint' : color))

const kennel = computed(() => page.path === 'start/machine' || page.path.startsWith('run/'))
</script>

<template>
  <header :class="[field, { 'on-ink': field === 'ink' }]">
    <div class="words">
      <p v-if="page.trick" class="trick">The trick: {{ page.trick }}</p>
      <h1 class="display">{{ page.title }}<BallDot v-if="!page.title.endsWith('?')" /></h1>
      <p>{{ page.description }}</p>
    </div>
    <TrickScene v-if="scene" :loop="scene" :field="field" class="scene" />
    <KitmanKennel
      v-else-if="kennel"
      class="house"
      :body="field === 'ink' ? 'var(--mint)' : 'var(--white)'"
      :roof="field === 'ink' ? 'var(--white)' : 'var(--ink)'"
    />
    <KitmanDog
      v-else
      class="wag blink sitter"
      :ground="`var(--${field})`"
      :night="field === 'ink'"
      ball="var(--ball)"
    />
  </header>
</template>

<style scoped>
header {
  position: relative;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 24px;
  min-height: 250px;
  overflow: hidden;
  border-radius: 32px;
  isolation: isolate;
}

/* Grass to stand on. */
header::before {
  position: absolute;
  inset: auto 0 0;
  z-index: -1;
  height: 30px;
  background: var(--ground);
  content: '';
}

.mint {
  background: var(--mint);
}

.butter {
  background: var(--butter);
}

.butter::before {
  background: var(--butter-ground);
}

.blush {
  background: var(--blush);
}

.ink {
  background: var(--ink);
  color: var(--white);
}

.ink::before {
  background: var(--leaf);
}

.words {
  flex: 1;
  align-self: flex-start;
  padding: 34px 0 54px clamp(22px, 3.4vw, 42px);
}

.trick {
  display: inline-block;
  margin-bottom: 14px;
  padding: 5px 14px;
  border-radius: 99px;
  background: var(--white);
  color: var(--ink);
  font-size: 15px;
  font-weight: 700;
}

h1 {
  font-size: clamp(42px, 5vw, 72px);
  text-wrap: balance;
}

.words p:last-child {
  max-width: 26em;
  margin-top: 16px;
  font-size: 20px;
  font-weight: 500;
  line-height: 1.4;
  text-wrap: pretty;
}

.sitter {
  width: 196px;
  margin: 0 34px 12px 0;
}

.house {
  flex: none;
  width: 190px;
  margin: 0 40px 0 0;
}

.scene {
  width: 240px;
  margin: 0 24px 12px 0;
}

.scene::after {
  display: none;
}

@media (max-width: 760px) {
  header {
    flex-direction: column;
    align-items: stretch;
    gap: 0;
  }

  .words {
    padding: 28px 22px 10px;
  }

  .sitter,
  .house,
  .scene {
    align-self: flex-end;
    width: 132px;
    margin: 0 20px 10px 0;
  }

  .scene {
    width: 220px;
  }
}
</style>
