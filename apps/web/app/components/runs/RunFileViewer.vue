<script setup lang="ts">
import { alignCheckLogColumns, formatBytes, runFileContentBytes, runFileTryWords } from '@kitman/core/browser'
import type { RunFileLinks } from '~/utils/run-file-links'
import { runFileMakers, type ShownFile } from '~/utils/run-files'

const props = defineProps<{
  /** The files the arrow keys and the filmstrip move between; the viewer opens on `startId`. */
  readonly files: readonly ShownFile[]
  readonly startId: string
  readonly startOffset?: number
  readonly startLine?: number
  readonly walkthrough?: boolean
  readonly runId: string
  readonly links: Pick<RunFileLinks, 'view' | 'download' | 'text'> & Partial<Pick<RunFileLinks, 'content'>>
  readonly remove: (file: ShownFile, note: string | undefined) => Promise<void>
  /** The Workspace's retention for Run files, once read; null keeps them as long as the Run. */
  readonly retentionDays?: number | null
}>()

const open = defineModel<boolean>('open', { required: true })

const currentId = ref(props.startId)

watch(
  () => [open.value, props.startId] as const,
  ([isOpen, startId]) => {
    if (isOpen) currentId.value = startId
  }
)

const index = computed(() => Math.max(0, props.files.findIndex(candidate => candidate.id === currentId.value)))

const file = computed(() => props.files[index.value])

const maker = computed(() => (file.value === undefined ? undefined : runFileMakers[file.value.madeBy]))

const title = computed(() =>
  props.walkthrough && file.value?.kind === 'image' ? 'Walkthrough' : (file.value?.name ?? 'File')
)

const said = ref('')

const actualSize = ref(false)

const details = ref(false)

const previewWidth = ref<390 | 834 | 1440>(834)

const confirming = ref(false)

const note = ref('')

const removing = ref(false)

const removeError = ref('')

const find = ref('')

const wrap = ref(false)

const alignColumns = ref(false)

/** The start of the log shown from an offset, whose lines give its prefixes' widths when they are aligned. */
const logHead = ref<{ readonly id: string; readonly text: string } | undefined>()

const logPageBytes = 256 * 1024

type Shown =
  | { readonly state: 'loading' }
  | { readonly state: 'failed' }
  | { readonly state: 'media'; readonly url: string }
  | { readonly state: 'page'; readonly html: string }
  | {
      readonly state: 'log'
      readonly text: string
      readonly start: number
      readonly next: number
      readonly total: number
      readonly firstLine: number
    }
  | { readonly state: 'download' }

const shown = ref<Shown>({ state: 'loading' })

/** Whether the current file's link was renewed once already; a second refusal is an error. */
let renewed = false

/** Bumped on every navigation, so a read that finishes late leaves the file now shown alone. */
let generation = 0

const fetchOk = async (id: string, headers: HeadersInit = {}) => {
  const attempt = async (renew: boolean) =>
    fetch(await props.links.view(id, { renew }), { headers, referrerPolicy: 'no-referrer' })

  const first = await attempt(false)

  if (first.ok) return first

  const second = await attempt(true)

  if (!second.ok) throw new Error(`Storage answered ${second.status}`)

  return second
}

/**
 * A page of a compressed log, which Kitman decompresses; storage holds only its compressed bytes. It goes on from the
 * content offset Kitman read to, since the redacted text it answers need not be as long.
 */
async function readStoredLogPage(target: ShownFile, start: number) {
  const read = await props.links.text(target.id, { offset: start, length: logPageBytes })

  return { text: read.text, next: read.end, total: runFileContentBytes(target) }
}

/** Reads one page of a log from `start`, ending at its last full line unless it reaches the end. */
async function readLogPage(target: ShownFile, start: number) {
  if (target.encoding !== undefined) return readStoredLogPage(target, start)

  const id = target.id
  const response = await fetchOk(id, { range: `bytes=${start}-${start + logPageBytes - 1}` })
  const range = /\/(\d+)$/u.exec(response.headers.get('content-range') ?? '')
  const bytes = new Uint8Array(await response.arrayBuffer())
  const whole = response.status !== 206
  const total = whole ? bytes.byteLength : Number(range?.[1] ?? start + bytes.byteLength)
  const page = whole ? bytes.subarray(start, start + logPageBytes) : bytes
  const reachesEnd = start + page.byteLength >= total
  const lastLine = page.lastIndexOf(0x0a)
  const kept = reachesEnd || lastLine < 0 ? page : page.subarray(0, lastLine + 1)

  return { text: new TextDecoder().decode(kept), next: start + kept.byteLength, total }
}

async function load(target: ShownFile, offsetOverride?: number) {
  const current = ++generation
  renewed = false
  shown.value = { state: 'loading' }

  const settle = (next: Shown) => {
    if (current === generation) shown.value = next
  }

  try {
    switch (target.kind) {
      case 'image':
      case 'video':
        return settle({ state: 'media', url: await props.links.view(target.id) })
      case 'html':
        return settle({ state: 'page', html: await (await fetchOk(target.id)).text() })
      case 'text': {
        const start =
          offsetOverride ?? (target.id === props.startId && props.startOffset !== undefined ? props.startOffset : 0)

        const firstLine =
          start > 0 && target.id === props.startId && props.startLine !== undefined ? props.startLine : 1

        return settle({ state: 'log', start, firstLine, ...(await readLogPage(target, start)) })
      }

      case 'other':
        return settle({ state: 'download' })
    }
  } catch {
    settle({ state: 'failed' })
  }
}

function showPage(event: Event, html: string) {
  // The frame has an origin of its own, which has no name to send to.
  if (event.target instanceof HTMLIFrameElement) event.target.contentWindow?.postMessage(html, '*')
}

async function mediaFailed() {
  const target = file.value

  if (target === undefined) return

  if (renewed) {
    shown.value = { state: 'failed' }

    return
  }

  renewed = true

  const current = generation
  const url = await props.links.view(target.id, { renew: true }).catch(() => undefined)

  if (current === generation) shown.value = url === undefined ? { state: 'failed' } : { state: 'media', url }
}

const loadingMore = ref(false)

async function loadMore() {
  const target = file.value
  const log = shown.value

  if (target === undefined || log.state !== 'log' || loadingMore.value) return

  const current = generation
  loadingMore.value = true

  try {
    const page = await readLogPage(target, log.next)

    if (current === generation) shown.value = { ...log, text: `${log.text}${page.text}`, next: page.next }
  } catch {
    said.value = 'The next part of the log could not be read. Try again.'
  } finally {
    loadingMore.value = false
  }
}

watch(
  () =>
    open.value && file.value !== undefined
      ? { file: file.value, offset: props.startOffset, line: props.startLine }
      : undefined,
  (next, previous) => {
    if (
      next === undefined ||
      (next.file.id === previous?.file.id && next.offset === previous.offset && next.line === previous.line)
    )
      return
    actualSize.value = false
    alignColumns.value = false
    confirming.value = false
    find.value = ''
    void load(next.file)
  },
  { immediate: true }
)

watch(alignColumns, async aligned => {
  const target = file.value
  const log = shown.value

  if (!aligned || target === undefined || log.state !== 'log' || log.start === 0 || logHead.value?.id === target.id)
    return

  const current = generation
  const head = await readLogPage(target, 0).catch(() => undefined)

  if (head !== undefined && current === generation) logHead.value = { id: target.id, text: head.text }
})

watch(open, isOpen => {
  if (!isOpen) {
    details.value = false
    said.value = ''
  }
})

function go(by: number) {
  if (props.files.length < 2) return
  const next = props.files[(index.value + by + props.files.length) % props.files.length]

  if (next === undefined) return
  currentId.value = next.id
  said.value = `${index.value + 1} of ${props.files.length}: ${next.name}`
}

const video = useTemplateRef<HTMLVideoElement>('video')

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && target.matches('input, textarea, select, video, [contenteditable="true"]')

function onKey(event: KeyboardEvent) {
  if (typing(event.target)) return

  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    event.preventDefault()
    go(event.key === 'ArrowRight' ? 1 : -1)
  }

  if (event.key === ' ' && file.value?.kind === 'video' && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault()

    if (video.value?.paused) void video.value.play()
    else video.value?.pause()
  }
}

function onEscape(event: KeyboardEvent) {
  if (!confirming.value) return
  event.preventDefault()
  confirming.value = false
}

const logLines = computed(() => {
  if (shown.value.state !== 'log') return []
  const raw = shown.value.text.replace(/\n$/u, '')

  const before = shown.value.start > 0 && logHead.value?.id === file.value?.id ? logHead.value?.text : undefined

  return (alignColumns.value ? alignCheckLogColumns(raw, before === undefined ? {} : { before }) : raw).split('\n')
})

const needle = computed(() => find.value.trim().toLowerCase())

const matches = computed(() =>
  needle.value === '' ? 0 : logLines.value.filter(line => line.toLowerCase().includes(needle.value)).length
)

const pieces = (line: string) => {
  if (needle.value === '') return [{ text: line, hit: false }]

  const found: { text: string; hit: boolean }[] = []
  const lower = line.toLowerCase()
  let from = 0

  for (let at = lower.indexOf(needle.value); at >= 0; at = lower.indexOf(needle.value, from)) {
    if (at > from) found.push({ text: line.slice(from, at), hit: false })
    found.push({ text: line.slice(at, at + needle.value.length), hit: true })
    from = at + needle.value.length
  }

  if (from < line.length) found.push({ text: line.slice(from), hit: false })

  return found
}

const stage = useTemplateRef<HTMLElement>('stage')

const { width: stageWidth } = useElementSize(stage)

const previewScale = computed(() => (stageWidth.value > 0 ? Math.min(1, (stageWidth.value - 4) / previewWidth.value) : 1))

const traceCommand = computed(() =>
  file.value !== undefined && /trace/iu.test(file.value.name) && file.value.name.endsWith('.zip')
    ? `npx playwright show-trace '${file.value.name.replaceAll("'", "'\\''")}'`
    : undefined
)

const until = computed(() =>
  props.retentionDays === undefined
    ? undefined
    : props.retentionDays === null
      ? 'As long as the Run'
      : `${props.retentionDays} day${props.retentionDays === 1 ? '' : 's'} after the Run settles`
)

async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text)
    said.value = done
  } catch {
    said.value = 'Copy isn’t available here. Select the text instead.'
  }
}

const address = useAppAddress()

const fileLink = (target: ShownFile) =>
  address.url(`/runs/${encodeURIComponent(props.runId)}?tab=files&file=${encodeURIComponent(target.id)}`)

async function download() {
  const target = file.value

  if (target === undefined) return

  try {
    const anchor = document.createElement('a')
    const contentUrl = target.encoding !== undefined ? props.links.content?.(target.id) : undefined

    anchor.href = contentUrl ?? (await props.links.download(target.id))
    anchor.download = target.name
    anchor.rel = 'noopener'
    anchor.click()
    said.value =
      contentUrl === undefined
        ? `Downloading ${target.name} through a link Kitman issued for you, valid 15 minutes.`
        : `Downloading ${target.name} through Kitman.`
  } catch {
    said.value = `${target.name} could not be downloaded. Try again.`
  }
}

async function confirmRemove() {
  const target = file.value

  if (target === undefined || removing.value) return
  removing.value = true
  removeError.value = ''

  try {
    await props.remove(target, note.value.trim() || undefined)
    note.value = ''
    confirming.value = false
    open.value = false
  } catch (error) {
    removeError.value = error instanceof Error ? error.message : 'The file was not removed.'
  } finally {
    removing.value = false
  }
}

const removeTrigger = useTemplateRef<{ $el: HTMLElement }>('removeTrigger')

const keepFile = () => {
  confirming.value = false

  return nextTick(() => removeTrigger.value?.$el.focus())
}

const confirmInput = useTemplateRef<{ inputRef?: HTMLInputElement }>('confirmInput')

watch(confirming, async isConfirming => {
  if (!isConfirming) return
  details.value = true
  await nextTick()
  confirmInput.value?.inputRef?.focus()
})
</script>

<template>
  <UModal
    v-model:open="open"
    fullscreen
    :title="title"
    :description="file?.caption ?? 'A file this Run kept'"
    :content="{ onEscapeKeyDown: onEscape }"
    :ui="{ content: 'kitman-viewer-dialog' }"
  >
    <template #content>
      <div v-if="file && maker" :class="['kitman-viewer', { 'is-details': details }]" @keydown="onKey">
        <div class="kitman-viewer-bar dark">
          <UButton icon="i-lucide-x" color="neutral" variant="outline" aria-label="Close viewer" @click="open = false" />
          <span class="kitman-viewer-title">{{ title }}</span>
          <span v-if="files.length > 1" class="kitman-viewer-position">{{ index + 1 }} of {{ files.length }}</span>
          <UButton
            v-if="file.kind === 'image'"
            icon="i-lucide-zoom-in"
            :label="actualSize ? 'Fit' : '100%'"
            color="neutral"
            :variant="actualSize ? 'soft' : 'outline'"
            :aria-pressed="actualSize"
            @click="actualSize = !actualSize"
          />
          <UButton
            class="kitman-viewer-details-toggle"
            icon="i-lucide-info"
            color="neutral"
            :variant="details ? 'soft' : 'outline'"
            aria-label="Details"
            :aria-pressed="details"
            @click="details = !details"
          />
          <UButton icon="i-lucide-download" color="neutral" variant="outline" :aria-label="`Download ${file.name}`" @click="download" />
        </div>

        <div ref="stage" class="kitman-viewer-main dark">
          <template v-if="files.length > 1">
            <UButton class="kitman-viewer-nav is-previous" icon="i-lucide-chevron-left" color="neutral" variant="outline" aria-label="Previous file" @click="go(-1)" />
            <UButton class="kitman-viewer-nav is-next" icon="i-lucide-chevron-right" color="neutral" variant="outline" aria-label="Next file" @click="go(1)" />
          </template>

          <USkeleton v-if="shown.state === 'loading'" class="kitman-viewer-loading" aria-label="Loading the file" />
          <div v-else-if="shown.state === 'failed'" class="kitman-viewer-error" role="alert">
            <UIcon name="i-lucide-triangle-alert" class="size-6" />
            <strong>Couldn’t load {{ file.name }}</strong>
            <p>Storage didn’t answer. An expired link is renewed for you, so this is something else.</p>
            <UButton icon="i-lucide-refresh-cw" label="Retry" color="neutral" variant="outline" @click="load(file)" />
          </div>
          <template v-else-if="shown.state === 'media'">
            <div v-if="file.kind === 'image'" :class="['kitman-viewer-image', { 'is-actual': actualSize }]">
              <img :src="shown.url" :alt="file.caption ?? file.name" @error="mediaFailed">
            </div>
            <video
              v-else
              ref="video"
              class="kitman-viewer-video"
              :src="shown.url"
              controls
              preload="metadata"
              :aria-label="`Video ${file.name}`"
              @error="mediaFailed"
            />
          </template>
          <div v-else-if="shown.state === 'page'" class="kitman-viewer-preview">
            <div class="kitman-viewer-preview-bar">
              <CommonFilterChips
                v-model="previewWidth"
                label="Preview width"
                :items="([390, 834, 1440] as const).map(width => ({ value: width, label: `${width}px` }))"
              />
              <span class="kitman-viewer-note"><UIcon name="i-lucide-shield-check" /> Runs in a sandbox with no access to Kitman or your session.</span>
            </div>
            <div class="kitman-viewer-preview-stage">
              <iframe
                :key="file.id"
                :title="`Preview of ${file.name}`"
                :src="address.href('/html-preview')"
                sandbox="allow-scripts"
                referrerpolicy="no-referrer"
                :style="{ width: `${previewWidth}px`, transform: `scale(${previewScale})` }"
                @load.once="showPage($event, shown.html)"
              />
            </div>
          </div>
          <div v-else-if="shown.state === 'log'" class="kitman-viewer-log">
            <div class="kitman-viewer-log-bar">
              <label class="sr-only" :for="`find-${file.id}`">Find in {{ file.name }}</label>
              <UInput :id="`find-${file.id}`" v-model="find" placeholder="Find" icon="i-lucide-search" class="min-w-0 flex-1" />
              <span class="kitman-viewer-note" aria-live="polite">{{ needle ? `${matches} line${matches === 1 ? '' : 's'} match` : '' }}</span>
              <UButton icon="i-lucide-columns-2" label="Align" color="neutral" :variant="alignColumns ? 'soft' : 'outline'" :aria-pressed="alignColumns" @click="alignColumns = !alignColumns" />
              <UButton icon="i-lucide-wrap-text" label="Wrap" color="neutral" :variant="wrap ? 'soft' : 'outline'" :aria-pressed="wrap" @click="wrap = !wrap" />
            </div>
            <div :class="['kitman-viewer-log-lines', { 'is-wrapped': wrap }]" tabindex="0" role="region" :aria-label="`${file.name} contents`">
              <div
                v-for="(line, number) in logLines"
                :key="number"
                :class="['kitman-viewer-log-line', { 'is-target': startLine !== undefined && file.id === startId && shown.firstLine + number === startLine }]"
              >
                <span aria-hidden="true">{{ shown.firstLine + number }}</span>
                <span><template v-for="(piece, at) in pieces(line)" :key="at"><mark v-if="piece.hit">{{ piece.text }}</mark><template v-else>{{ piece.text }}</template></template></span>
              </div>
            </div>
            <p v-if="shown.start > 0 || shown.next < shown.total" class="kitman-viewer-note">
              <template v-if="shown.start > 0">
                Showing {{ formatBytes(shown.start) }}–{{ formatBytes(shown.next) }} of {{ formatBytes(shown.total) }} (from line {{ shown.firstLine }}).
                <UButton label="Load from start" size="xs" color="neutral" variant="outline" @click="load(file, 0)" />
              </template>
              <template v-else>
                Showing the first {{ formatBytes(shown.next) }} of {{ formatBytes(shown.total) }}.
              </template>
              <UButton v-if="shown.next < shown.total" label="Load the next 256 KiB" size="xs" color="neutral" variant="outline" :loading="loadingMore" @click="loadMore" />
            </p>
          </div>
          <div v-else class="kitman-viewer-download">
            <UIcon name="i-lucide-file-archive" class="size-8" />
            <strong>{{ file.name }}</strong>
            <p class="text-sm text-muted">
              {{ file.contentType }} · {{ formatBytes(file.byteSize) }}. Kitman doesn’t open this kind of file in the page. Download it and open it on your machine{{ traceCommand ? ':' : '.' }}
            </p>
            <pre v-if="traceCommand"><code>{{ traceCommand }}</code></pre>
            <div class="flex flex-wrap gap-2">
              <UButton icon="i-lucide-download" label="Download" @click="download" />
              <UButton v-if="traceCommand" icon="i-lucide-copy" label="Copy command" color="neutral" variant="outline" @click="copy(traceCommand, 'Command copied')" />
            </div>
          </div>
        </div>

        <div class="kitman-viewer-caption dark">
          <p v-if="file.kind === 'image' && file.caption">{{ file.caption }}</p>
          <div v-if="files.length > 1" class="kitman-viewer-film" role="group" :aria-label="walkthrough ? 'Files in the walkthrough' : `Files in ${file.step}`">
            <button
              v-for="(entry, position) in files"
              :key="entry.id"
              type="button"
              :aria-current="entry.id === file.id"
              :aria-label="`${position + 1}: ${entry.name}`"
              @click="currentId = entry.id"
            >
              <RunsRunFileThumb :file="entry" :links="links" />
            </button>
          </div>
        </div>

        <aside class="kitman-viewer-details" aria-label="About this file">
          <div class="grid gap-1">
            <h2 class="kitman-viewer-name">{{ file.name }}</h2>
            <p v-if="file.caption" class="text-sm text-muted">{{ file.caption }}</p>
          </div>
          <div :class="['kitman-viewer-maker', `is-${file.madeBy}`]">
            <strong>{{ maker.label }}</strong>
            <span>{{ maker.means }}</span>
          </div>
          <dl class="kitman-viewer-facts">
            <dt>Step</dt>
            <dd>{{ [file.step, ...runFileTryWords(file)].join(', ') }}</dd>
            <dt>Kept</dt>
            <dd><CommonTimestamp :at="file.createdAt" /></dd>
            <dt>Size</dt>
            <dd>
              {{ formatBytes(runFileContentBytes(file)) }}<template v-if="file.encoding">, {{ formatBytes(file.byteSize) }} stored</template>
            </dd>
            <dt>SHA-256</dt>
            <dd class="kitman-viewer-digest">
              <code>{{ file.sha256 }}</code>
              <UButton icon="i-lucide-copy" size="xs" color="neutral" variant="ghost" aria-label="Copy SHA-256" @click="copy(file.sha256, 'SHA-256 copied')" />
            </dd>
            <template v-if="until">
              <dt>Until</dt>
              <dd>{{ until }}</dd>
            </template>
          </dl>
          <div class="flex flex-wrap gap-2">
            <UButton icon="i-lucide-download" label="Download" size="sm" variant="soft" @click="download" />
            <UButton
              icon="i-lucide-link"
              label="Copy link"
              size="sm"
              color="neutral"
              variant="outline"
              @click="copy(fileLink(file), 'Link copied. It opens this file in Kitman for people who can see it.')"
            />
            <UButton
              ref="removeTrigger"
              icon="i-lucide-trash-2"
              label="Remove"
              size="sm"
              color="error"
              variant="outline"
              @click="confirming = true"
            />
          </div>
          <div v-if="confirming" class="space-y-2">
            <CommonConfirmPrompt
              :confirm-label="`Remove ${file.name} for everyone; this can’t be undone`"
              note="The Run keeps a note that you removed it, and when."
              size="sm"
              :loading="removing"
              @confirm="confirmRemove"
              @keep="keepFile"
            >
              <UFormField label="Why (optional)" name="removeNote" class="w-full">
                <UInput ref="confirmInput" v-model="note" placeholder="e.g. Shows an API token" class="w-full" />
              </UFormField>
            </CommonConfirmPrompt>
            <p v-if="removeError" class="text-sm text-error" role="alert">{{ removeError }}</p>
          </div>
        </aside>

        <p class="sr-only" role="status">{{ said }}</p>
      </div>
    </template>
  </UModal>
</template>
