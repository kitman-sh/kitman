<script setup lang="ts">
import type { ShallowRef } from 'vue'

const props = defineProps<{
  id: string
  heading: string
  icon: string
  /** What one entry is called, such as "criterion". */
  noun: string
  /** The Task the entries belong to. */
  owner: string
  entries: readonly string[]
  /**
   * Writes the entries `next` works out from the ones the Task holds when it is written, one write at a time; resolves
   * the entries the Task then holds, or undefined when nothing was written.
   */
  save: (next: (entries: readonly string[]) => readonly string[] | undefined) => Promise<readonly string[] | undefined>
}>()

type Row = { readonly id: number; readonly text: string }

type Change =
  | { readonly kind: 'append'; readonly id: number; readonly text: string }
  | { readonly kind: 'restore'; readonly id: number; readonly text: string }
  | { readonly kind: 'replace'; readonly id: number; readonly text: string }
  | { readonly kind: 'remove'; readonly id: number }

/** A write on its way: the rows it was worked out from and the rows it sends. */
type Sending = { readonly change: Change; readonly before: readonly Row[]; readonly rows: readonly Row[] }

/** One Task's entries as rows, so a change made on a row stays on that row whatever else changes. */
type Session = {
  readonly owner: string
  /** The entries the Task holds. */
  readonly saved: ShallowRef<readonly Row[]>
  readonly pending: ShallowRef<readonly Change[]>
  /** Every row's id in list order, removed ones too, so a removed row can be put back in its place. */
  readonly order: number[]
  sending?: Sending
}

let lastId = 0

const texts = (rows: readonly Row[]) => rows.map(row => row.text)

const sameEntries = (left: readonly string[], right: readonly string[]) =>
  left.length === right.length && left.every((entry, index) => entry === right[index])

const drafts = reactive(new Map<number, string>())

const isTyped = (row: Row) => drafts.has(row.id)

/**
 * Gives each of `entries` the row of `rows` it most likely is, keeping their order and, where several fit equally, a
 * row being typed in; an entry no row fits gets a new row.
 */
const align = (rows: readonly Row[], entries: readonly string[]): readonly Row[] => {
  const score = (row: Row) => rows.length + 1 + (isTyped(row) ? 1 : 0)
  const best = Array.from({ length: rows.length + 1 }, () => Array.from({ length: entries.length + 1 }, () => 0))
  const bestFrom = (at: number, to: number) => best[at]?.[to] ?? 0

  const keeps = (at: number, to: number) => {
    const row = rows[at]

    return row !== undefined && row.text === entries[to] ? score(row) + bestFrom(at + 1, to + 1) : 0
  }

  for (let at = rows.length - 1; at >= 0; at -= 1)
    for (let to = entries.length - 1; to >= 0; to -= 1)
      best[at]?.splice(to, 1, Math.max(keeps(at, to), bestFrom(at + 1, to), bestFrom(at, to + 1)))

  const aligned = new Array<Row>()
  let at = 0

  entries.forEach((entry, to) => {
    while (at < rows.length && keeps(at, to) !== bestFrom(at, to) && bestFrom(at, to) === bestFrom(at + 1, to)) at += 1

    const row = rows[at]

    if (row !== undefined && keeps(at, to) > 0 && keeps(at, to) === bestFrom(at, to)) {
      aligned.push(row)
      at += 1
    } else aligned.push({ id: ++lastId, text: entry })
  })

  return aligned
}

const remember = (session: Session, rows: readonly Row[]) => {
  rows.forEach((row, at) => {
    if (session.order.includes(row.id)) return

    const before = rows[at - 1]

    session.order.splice(before === undefined ? 0 : session.order.indexOf(before.id) + 1, 0, row.id)
  })
}

/** `entries` as rows of `session`, matched first to the rows a write on its way left or would leave. */
const adopt = (session: Session, entries: readonly string[]) => {
  const known = [session.saved.value, session.sending?.rows, session.sending?.before]
  const rows = known.find(candidate => candidate !== undefined && sameEntries(texts(candidate), entries))

  return rows ?? align(session.sending?.rows ?? session.saved.value, entries)
}

const keep = (session: Session, rows: readonly Row[]) => {
  remember(session, rows)
  session.saved.value = rows
}

/** `rows` with `change` made, or undefined when the row it changes is gone. */
const applyChange = (session: Session, rows: readonly Row[], change: Change): readonly Row[] | undefined => {
  const at = rows.findIndex(row => row.id === change.id)

  switch (change.kind) {
    case 'append':
      return at === -1 ? [...rows, { id: change.id, text: change.text }] : rows
    case 'restore': {
      if (at !== -1) return rows

      const placed = session.order.indexOf(change.id)

      const after = session.order
        .slice(0, Math.max(placed, 0))
        .findLast(id => rows.some(row => row.id === id))

      const index = after === undefined ? 0 : rows.findIndex(row => row.id === after) + 1

      return [...rows.slice(0, index), { id: change.id, text: change.text }, ...rows.slice(index)]
    }

    case 'replace':
      return at === -1 ? undefined : rows.map(row => (row.id === change.id ? { id: row.id, text: change.text } : row))
    case 'remove':
      return at === -1 ? undefined : rows.filter(row => row.id !== change.id)
  }
}

const project = (session: Session) =>
  session.pending.value.reduce((rows, change) => applyChange(session, rows, change) ?? rows, session.saved.value)

const open = (owner: string, entries: readonly string[]): Session => {
  const session: Session = { owner, saved: shallowRef([]), pending: shallowRef([]), order: [] }

  keep(session, entries.map(text => ({ id: ++lastId, text })))

  return session
}

const session = shallowRef<Session>(open(props.owner, props.entries))

watch(
  () => [props.owner, props.entries] as const,
  ([owner, entries]) => {
    if (owner !== session.value.owner) {
      drafts.clear()
      session.value = open(owner, entries)

      return
    }

    keep(session.value, adopt(session.value, entries))
  }
)

const rows = computed(() => project(session.value))

const shownText = (row: Row) => drafts.get(row.id) ?? row.text

const label = computed(() => `${props.noun.charAt(0).toUpperCase()}${props.noun.slice(1)}`)

const added = ref('')

let unmounted = false

onBeforeUnmount(() => {
  unmounted = true
})

const list = useTemplateRef<HTMLOListElement>('list')

const fit = (area: HTMLTextAreaElement) => {
  area.style.height = 'auto'
  area.style.height = `${area.scrollHeight + area.offsetHeight - area.clientHeight}px`
}

const fitAll = () => list.value?.querySelectorAll('textarea').forEach(fit)

onMounted(fitAll)

watch(() => rows.value.map(shownText), () => nextTick(fitAll))

let listWidth: number | undefined

useResizeObserver(list, ([entry]) => {
  if (entry === undefined || entry.contentRect.width === listWidth) return

  listWidth = entry.contentRect.width
  fitAll()
})

const isCurrent = (owner: string) => !unmounted && session.value.owner === owner

const toast = useToast()

const describe = (text: string) => (text.trim() === '' ? `An empty ${props.noun}` : text)

/** Says a change was not saved because the row it changes was removed first. */
const lost = (change: Change) => {
  if (change.kind !== 'replace' || unmounted) return

  toast.add({
    title: `${label.value} not saved`,
    description: `${change.text}: the ${props.noun} it changed is gone.`,
    color: 'error',
    icon: 'i-lucide-circle-alert'
  })
}

/** Shows `change` at once and writes it on the entries as they are when it is written; resolves the rows saved then. */
const enqueue = async (change: Change) => {
  const target = session.value

  target.pending.value = [...target.pending.value, change]
  remember(target, project(target))

  let sending: Sending | undefined

  const next = (entries: readonly string[]) => {
    const before = adopt(target, entries)

    keep(target, before)

    const rows = applyChange(target, before, change)

    if (rows === undefined) lost(change)

    if (rows === undefined || sameEntries(texts(rows), entries)) return undefined

    sending = { change, before, rows }
    target.sending = sending

    return texts(rows)
  }

  try {
    const saved = await props.save(next).catch(() => undefined)

    if (sending === undefined) return undefined

    if (saved === undefined) {
      if (target.saved.value === sending.rows) keep(target, sending.before)

      return undefined
    }

    const rows = adopt(target, saved)

    keep(target, rows)

    return rows
  } finally {
    if (target.sending === sending) target.sending = undefined

    target.pending.value = target.pending.value.filter(pending => pending !== change)
  }
}

const add = () => {
  const text = added.value.trim()

  if (text.length === 0) return

  added.value = ''

  return enqueue({ kind: 'append', id: ++lastId, text })
}

const remove = async (row: Row) => {
  const owner = session.value.owner

  drafts.delete(row.id)

  const saved = await enqueue({ kind: 'remove', id: row.id })

  if (saved === undefined || saved.some(kept => kept.id === row.id) || !isCurrent(owner)) return

  let undone = false

  toast.add({
    title: `${label.value} removed`,
    description: describe(row.text),
    icon: 'i-lucide-trash-2',
    actions: [
      {
        label: 'Undo',
        color: 'neutral',
        variant: 'outline',
        onClick: () => {
          if (undone || !isCurrent(owner)) return

          undone = true
          void enqueue({ kind: 'restore', id: row.id, text: row.text })
        }
      }
    ]
  })
}

const type = (row: Row, text: string) => {
  drafts.set(row.id, text)
}

const commit = (row: Row) => {
  const draft = drafts.get(row.id)

  if (draft === undefined) return

  drafts.delete(row.id)

  const text = draft.trim()

  if (text === row.text) return

  return text === '' ? remove(row) : enqueue({ kind: 'replace', id: row.id, text })
}
</script>

<template>
  <section :aria-labelledby="id" class="space-y-2">
    <h2 :id="id" class="text-sm font-semibold">{{ heading }}</h2>
    <ol ref="list" class="space-y-1">
      <li v-for="(row, index) in rows" :key="row.id" class="group flex items-start gap-2">
        <UIcon :name="icon" class="mt-2 size-4 shrink-0 text-muted" aria-hidden="true" />
        <UTextarea
          :model-value="shownText(row)"
          variant="ghost"
          :rows="1"
          class="flex-1"
          :ui="{ base: 'resize-none overflow-hidden' }"
          :aria-label="`${label} ${index + 1}`"
          @update:model-value="text => type(row, String(text))"
          @blur="commit(row)"
          @keydown.enter.exact.prevent="commit(row)"
        />
        <UButton
          icon="i-lucide-x"
          color="neutral"
          variant="ghost"
          size="xs"
          class="pointer-events-none mt-1 opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
          :aria-label="`Remove ${noun} ${index + 1}`"
          @pointerdown.prevent
          @click="remove(row)"
        />
      </li>
    </ol>
    <form class="flex items-center gap-2" @submit.prevent="add">
      <UIcon name="i-lucide-plus" class="size-4 shrink-0 text-muted" aria-hidden="true" />
      <UInput v-model="added" variant="ghost" class="flex-1" :placeholder="`Add a ${noun}`" :aria-label="`New ${noun}`" />
      <UButton v-if="added.trim()" type="submit" label="Add" size="xs" color="neutral" variant="outline" />
    </form>
  </section>
</template>
