<script setup lang="ts">
import { docsOrder } from '#shared/docs'
import type { DocsHit } from '~/composables/useDocsSearch'

const dialog = useTemplateRef<HTMLDialogElement>('dialog')

const { words, hits, chosen, looking, lost, list, box, move, go } = useDocsSearch(7)

const open = () => {
  words.value = ''
  dialog.value?.showModal()
}

const visit = async (hit?: DocsHit) => {
  if (await go(hit)) dialog.value?.close()
}

/** ⌘K or Ctrl K anywhere, and `/` unless you are typing. */
const onKey = (event: KeyboardEvent) => {
  const typing = event.target instanceof HTMLInputElement
  const asks = (event.key === 'k' && (event.metaKey || event.ctrlKey)) || (event.key === '/' && !typing)

  if (!asks) return
  event.preventDefault()
  open()
}

onMounted(() => window.addEventListener('keydown', onKey))

onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

defineExpose({ open })

const starts = docsOrder.slice(0, 5)
</script>

<template>
  <dialog ref="dialog" aria-label="Search the docs" @click.self="dialog?.close()">
    <div class="sheet">
      <KitmanDog class="wag blink peek" night />
      <input
        v-model="words"
        v-bind="box"
        aria-label="Search the docs"
        placeholder="Sniff something out"
        autofocus
        @keydown.down.prevent="move(1)"
        @keydown.up.prevent="move(-1)"
        @keydown.enter.prevent="visit()"
      />
      <div class="found">
        <DocsHits v-if="looking" v-model:chosen="chosen" :hits="hits" :lost="lost" :list="list" @go="visit" />
        <ul v-else class="quiet-list">
          <li v-for="page in starts" :key="page.path">
            <NuxtLink :to="`/docs/${page.path}`" @click="dialog?.close()">{{ page.text }}</NuxtLink>
          </li>
        </ul>
      </div>
    </div>
  </dialog>
</template>

<style scoped>
dialog {
  width: min(720px, calc(100vw - 32px));
  max-width: none;
  max-height: none;
  margin: 118px auto auto;
  padding: 0;
  overflow: visible;
  border: 0;
  background: none;
  color: var(--ink);
}

dialog::backdrop {
  background: rgb(16 24 43 / 62%);
}

dialog[open] {
  animation: drop 0.35s var(--bounce);
}

@keyframes drop {
  from {
    transform: translateY(-24px) scale(0.96);
  }
}

.sheet {
  position: relative;
  padding: 16px;
  border-radius: 28px;
  background: var(--white);
}

.peek {
  position: absolute;
  right: 36px;
  bottom: calc(100% - 5px);
  width: 112px;
}

input {
  width: 100%;
  min-height: 60px;
  padding-inline: 20px;
  border: 0;
  border-radius: 18px;
  background: var(--grey);
  font-size: 20px;
  font-weight: 600;
}

input::placeholder {
  color: var(--slate);
  opacity: 1;
}

.found {
  max-height: min(560px, 100dvh - 260px);
  margin-top: 10px;
  overflow-y: auto;
}

a {
  display: block;
  padding: 11px 18px;
  border-radius: 16px;
  color: var(--ink);
  font-family: var(--display);
  font-size: 19px;
  font-weight: 700;
  text-decoration: none;
}

a:hover {
  background: var(--mist);
}

/* A phone on its side: the list needs the room Kitman stands in. */
@media (max-height: 560px) {
  dialog {
    margin-top: 12px;
  }

  .peek {
    display: none;
  }

  .found {
    max-height: calc(100dvh - 126px);
  }
}
</style>
