<script setup lang="ts">
import { MarkdownDocument } from '@comark/vue'
import DocsBuildFlow from './DocsBuildFlow.vue'
import DocsCallout from './DocsCallout.vue'
import DocsCards from './DocsCards.vue'
import DocsCode from './DocsCode.vue'
import DocsLink from './DocsLink.vue'
import DocsMore from './DocsMore.vue'
import DocsTable from './DocsTable.vue'
import DocsWays from './DocsWays.vue'
import type { DocsPage } from '#shared/docs'

const { page } = defineProps<{ readonly page: DocsPage }>()

const components = {
  a: DocsLink,
  blockquote: DocsCallout,
  'build-flow': DocsBuildFlow,
  cards: DocsCards,
  more: DocsMore,
  pre: DocsCode,
  table: DocsTable,
  ways: DocsWays
}
</script>

<template>
  <MarkdownDocument :class="['prose', { steps: page.steps }]" :value="{ nodes: page.body }" :components="components" />
</template>

<style>
.prose {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 18px;
  font-size: 18px;
  line-height: 1.55;
}

.prose h2 {
  margin-top: 30px;
  font-family: var(--display);
  font-size: 34px;
  font-weight: 800;
  line-height: 1.08;
  letter-spacing: -0.025em;
  scroll-margin-top: 24px;
}

.prose h2:first-child {
  margin-top: 0;
}

.prose h3 {
  margin-top: 14px;
  font-family: var(--display);
  font-size: 24px;
  font-weight: 800;
  line-height: 1.15;
  letter-spacing: -0.015em;
  scroll-margin-top: 24px;
}

.prose ul,
.prose ol {
  display: grid;
  gap: 8px;
  padding-left: 26px;
}

.prose li::marker {
  color: var(--ball);
  font-weight: 700;
}

.prose code {
  padding: 2px 7px;
  border-radius: 7px;
  background: var(--grey);
  font: 600 0.86em var(--code);
  overflow-wrap: anywhere;
}

.prose kbd {
  padding: 3px 9px;
  border-radius: 9px;
  background: var(--grey);
  font: 600 0.86em var(--code);
}

/* One paragraph in a way comes without its p, so its words flow in the way itself. */
.prose .way > * + * {
  margin-top: 14px;
}

html:not([data-way='terminal'], [data-way='agent']) .way:not(.way-web),
html[data-way='terminal'] .way:not(.way-terminal),
html[data-way='agent'] .way:not(.way-agent) {
  display: none;
}

/* A guide in steps: each heading has its number in a ball. */
.prose.steps {
  counter-reset: step;
  padding-left: 72px;
}

.prose.steps h2 {
  position: relative;
  counter-increment: step;
}

.prose.steps h2::before {
  position: absolute;
  top: -7px;
  left: -72px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 50px;
  height: 50px;
  border-radius: 50%;
  background: var(--white);
  box-shadow: inset 0 0 0 4px var(--line);
  font-size: 24px;
  letter-spacing: 0;
  content: counter(step);
}

.prose.steps h2:first-of-type::before {
  background: var(--ball);
  box-shadow: none;
}

@media (max-width: 560px) {
  .prose.steps {
    padding-left: 0;
  }

  .prose.steps h2 {
    padding-left: 60px;
  }

  .prose.steps h2::before {
    left: 0;
    width: 44px;
    height: 44px;
  }
}
</style>
