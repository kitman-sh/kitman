<script setup lang="ts">
import { docsGroupOf, docsOrder } from '#shared/docs'
import { site } from '#shared/site'

type Hit = { readonly title: string; readonly part: string; readonly to: string; readonly text: string }

const dialog = useTemplateRef<HTMLDialogElement>('dialog')

const words = ref('')

const hits = ref<readonly Hit[]>([])

const chosen = ref(0)

/** The same search as `kitman docs search`, loaded when someone first looks for something. */
const search = async (query: string) => {
  if (query.trim() === '') return []
  const { searchDocs } = await import('@kitman/mcp/docs')

  return searchDocs({ query, limit: 7 }).items.map(({ title, path, link, excerpt }): Hit => {
    const page = path.split('#')[0] ?? path
    const [guide = title, heading] = title.split(' › ')

    return {
      title: heading ?? guide,
      part: heading === undefined ? (docsGroupOf(page)?.title ?? 'Docs') : guide,
      to: link.replace(site.url, ''),
      text: excerpt
    }
  })
}

watch(words, async query => {
  const found = await search(query)

  // A slower, older search never replaces a newer one.
  if (query !== words.value) return
  hits.value = found
  chosen.value = 0
})

const open = () => {
  words.value = ''
  dialog.value?.showModal()
}

const go = async (hit: Hit | undefined) => {
  if (hit === undefined) return
  dialog.value?.close()
  await navigateTo(hit.to, { external: !hit.to.startsWith('/') })
}

const move = (by: number) => {
  chosen.value = Math.max(0, Math.min(hits.value.length - 1, chosen.value + by))
}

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
        type="search"
        aria-label="Search the docs"
        placeholder="Sniff something out"
        autocomplete="off"
        autofocus
        @keydown.down.prevent="move(1)"
        @keydown.up.prevent="move(-1)"
        @keydown.enter.prevent="go(hits[chosen])"
      />
      <ul class="quiet-list" aria-live="polite">
        <template v-if="words.trim() === ''">
          <li v-for="page in starts" :key="page.path">
            <NuxtLink :to="`/docs/${page.path}`" @click="dialog?.close()"><b>{{ page.text }}</b></NuxtLink>
          </li>
        </template>
        <li v-for="(hit, index) in hits" v-else :key="hit.to">
          <a :href="hit.to" :class="{ chosen: index === chosen }" @click.prevent="go(hit)" @pointermove="chosen = index">
            <b>{{ hit.title }}</b><em>{{ hit.part }}</em>
            <span>{{ hit.text }}</span>
          </a>
        </li>
        <li v-if="words.trim() !== '' && hits.length === 0" class="none">Nothing here. Try fewer words.</li>
      </ul>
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

ul {
  display: grid;
  gap: 2px;
  max-height: min(60vh, 560px);
  margin-top: 10px;
  overflow-y: auto;
}

a {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: baseline;
  gap: 2px 16px;
  padding: 11px 18px;
  border-radius: 14px;
  color: var(--ink);
  text-decoration: none;
}

a:hover,
.chosen {
  background: var(--mist);
}

b {
  font-family: var(--display);
  font-size: 19px;
  font-weight: 700;
}

em {
  color: var(--slate);
  font-size: 14px;
  font-style: normal;
  font-weight: 600;
}

a span {
  display: -webkit-box;
  grid-column: 1 / -1;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  color: var(--slate);
  font-size: 15px;
  line-height: 1.4;
}

.none {
  padding: 14px 18px 10px;
  font-weight: 600;
}
</style>
