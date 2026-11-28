<script setup lang="ts">
import type { RunFileLinks } from '~/utils/run-file-links'
import { runFileMakers, type ShownFile } from '~/utils/run-files'

const props = defineProps<{
  readonly images: readonly ShownFile[]
  readonly pair?: { readonly before: string; readonly after: string }
  readonly links: Pick<RunFileLinks, 'view'>
}>()

const mode = ref<'swipe' | 'side'>('swipe')

const beforeId = ref(props.pair?.before)

const afterId = ref(props.pair?.after)

const before = computed(() => props.images.find(image => image.id === beforeId.value))

const after = computed(() => props.images.find(image => image.id === afterId.value))

const options = computed(() => props.images.map(image => ({ label: image.name, value: image.id })))

const urls = ref<Record<string, string>>({})

const renewed = new Set<string>()

async function load(id: string, renew = false) {
  const url = await props.links.view(id, renew ? { renew } : undefined).catch(() => undefined)

  if (url !== undefined) urls.value = { ...urls.value, [id]: url }
}

watch(
  () => [beforeId.value, afterId.value],
  ids => {
    for (const id of ids) if (id && urls.value[id] === undefined) void load(id)
  },
  { immediate: true }
)

function failed(id: string) {
  if (renewed.has(id)) return
  renewed.add(id)
  void load(id, true)
}

const position = ref(50)

const slider = useId()

const steps = new Map<string, (at: number) => number>([
  ['ArrowLeft', at => at - 1],
  ['ArrowDown', at => at - 1],
  ['ArrowRight', at => at + 1],
  ['ArrowUp', at => at + 1],
  ['PageDown', at => at - 10],
  ['PageUp', at => at + 10],
  ['Home', () => 0],
  ['End', () => 100]
])

function stepped(event: KeyboardEvent) {
  const step = steps.get(event.key)

  if (step === undefined) return
  event.preventDefault()
  position.value = Math.min(100, Math.max(0, step(position.value)))
}

const dragging = ref(false)

const swipe = useTemplateRef<HTMLElement>('swipe')

function dragTo(event: PointerEvent) {
  const box = swipe.value?.getBoundingClientRect()

  if (box === undefined || box.width === 0) return
  position.value = Math.round(Math.min(100, Math.max(0, ((event.clientX - box.left) / box.width) * 100)))
}

function dragStart(event: PointerEvent) {
  dragging.value = true
  swipe.value?.setPointerCapture(event.pointerId)
  dragTo(event)
}
</script>

<template>
  <div class="kitman-compare">
    <div class="kitman-compare-bar">
      <CommonFilterChips
        v-model="mode"
        label="Compare as"
        :items="[
          { value: 'swipe', label: 'Swipe', icon: 'i-lucide-columns-2' },
          { value: 'side', label: 'Side by side' }
        ]"
      />
      <USelect v-model="beforeId" :items="options" size="sm" aria-label="Before" placeholder="Before" class="kitman-compare-pick" />
      <USelect v-model="afterId" :items="options" size="sm" aria-label="After" placeholder="After" class="kitman-compare-pick" />
    </div>
    <p v-if="before && after" class="kitman-compare-makers text-sm">
      <span v-for="[word, image] in [['Before', before], ['After', after]] as const" :key="word">
        {{ word }}
        <span :class="['kitman-file-maker', `is-${image.madeBy}`]">{{ runFileMakers[image.madeBy].short }}</span>
        <span class="text-muted">{{ image.step }}</span>
      </span>
    </p>
    <p v-if="!before || !after" class="text-sm text-muted">Choose a before and an after to compare them.</p>
    <div
      v-else-if="mode === 'swipe'"
      ref="swipe"
      class="kitman-compare-swipe"
      @pointerdown="dragStart"
      @pointermove="event => dragging && dragTo(event)"
      @pointerup="dragging = false"
      @pointercancel="dragging = false"
    >
      <img v-if="after && urls[after.id]" :src="urls[after.id]" :alt="`After: ${after.caption ?? after.name}`" @error="failed(after.id)">
      <div class="kitman-compare-top" :style="{ clipPath: `inset(0 ${100 - position}% 0 0)` }">
        <img v-if="before && urls[before.id]" :src="urls[before.id]" :alt="`Before: ${before.caption ?? before.name}`" @error="failed(before.id)">
      </div>
      <span class="kitman-compare-label is-before" aria-hidden="true">Before</span>
      <span class="kitman-compare-label is-after" aria-hidden="true">After</span>
      <span class="kitman-compare-handle" :style="{ left: `${position}%` }" aria-hidden="true" />
      <label class="sr-only" :for="slider">Reveal before and after</label>
      <input
        :id="slider"
        v-model.number="position"
        type="range"
        min="0"
        max="100"
        :aria-valuetext="`${position}% before`"
        @keydown="stepped"
      >
    </div>
    <div v-else class="kitman-compare-side">
      <figure v-for="[word, image] in [['Before', before], ['After', after]] as const" :key="word">
        <img v-if="image && urls[image.id]" :src="urls[image.id]" :alt="image.caption ?? image.name" @error="failed(image.id)">
        <figcaption>{{ word }} · {{ image?.name }}</figcaption>
      </figure>
    </div>
    <p v-if="after?.caption" class="text-sm text-muted">{{ after.caption }}</p>
  </div>
</template>
