<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import type { Vision } from '@kitman-sh/sdk/effect'
import { visionCard } from '~/utils/visions'
import { statusLabel } from '~/utils/missions'
import { useMarkdownRendered } from '~/composables/use-markdown-rendered'

const props = defineProps<{ vision: Vision; nameOf: (userId: string | undefined) => string | undefined }>()

const card = computed(() => visionCard(props.vision))

const owner = computed(() => props.nameOf(props.vision.ownerId))

const headingId = computed(() => `vision-${props.vision.id}`)

const descriptionId = computed(() => `vision-${props.vision.id}-description`)

const expanded = ref(false)

const description = useTemplateRef<HTMLElement>('description')

/** Whether the collapsed description runs past its three clamped lines, as rendered at the card's width. */
const overflows = ref(false)

function measure() {
  const element = description.value

  if (element !== null && !expanded.value) overflows.value = element.scrollHeight > element.clientHeight
}

const rendered = useMarkdownRendered()

const measureRendered = async () => {
  await rendered()
  measure()
}

useResizeObserver(description, measure)

onMounted(measureRendered)

watch(() => props.vision.description, measureRendered)

watch(expanded, measureRendered)
</script>

<template>
  <section class="kitman-vision-card" :aria-labelledby="headingId">
    <div class="kitman-vision-head">
      <div class="kitman-vision-title">
        <h2 :id="headingId">
          <NuxtLink :to="card.to" class="hover:underline">{{ vision.name }}</NuxtLink>
        </h2>
        <UBadge :label="statusLabel(vision.status)" color="neutral" variant="soft" />
        <span v-if="owner" class="kitman-vision-owner">
          <UAvatar :alt="owner" size="2xs" />
          <span>{{ owner }}</span>
        </span>
        <span v-if="vision.targetDate" class="text-sm text-muted tabular-nums">
          Target {{ vision.targetDate }}
        </span>
      </div>
      <div v-if="vision.description">
        <div :id="descriptionId" ref="description" :class="{ 'line-clamp-3': !expanded }">
          <MarkdownText :text="vision.description" class="text-sm text-muted" />
        </div>
        <UButton
          v-if="overflows || expanded"
          :label="expanded ? 'Show less' : 'Show more'"
          :aria-expanded="expanded"
          :aria-controls="descriptionId"
          size="xs"
          color="neutral"
          variant="link"
          class="px-0"
          @click="expanded = !expanded"
        />
      </div>
      <div class="kitman-vision-rollup">
        <div v-if="card.meter" class="kitman-vision-meter">
          <UProgress
            :model-value="card.meter.value"
            size="sm"
            class="flex-1"
            :aria-label="`${vision.name}: ${card.meter.counts}`"
          />
          <span class="text-sm tabular-nums">{{ card.meter.label }} · {{ card.meter.counts }}</span>
        </div>
        <ul v-if="card.health.length > 0" class="kitman-vision-health" :aria-label="`${missionCopy.noun} health`">
          <li v-for="chip in card.health" :key="chip.health">
            <UBadge :label="chip.label" :color="chip.color" variant="soft" />
          </li>
        </ul>
      </div>
    </div>
    <ul v-if="card.projects.length > 0" class="kitman-vision-projects" :aria-label="`${vision.name} ${missionCopy.plural}`">
      <li v-for="project in card.projects" :key="project.id">
        <NuxtLink :to="project.to" class="kitman-vision-project">
          <UIcon name="i-lucide-box" class="size-4 shrink-0 text-muted" />
          <span class="kitman-vision-project-name">{{ project.name }}</span>
          <UBadge :label="project.health.label" :color="project.health.color" variant="soft" />
          <span class="kitman-vision-meter kitman-vision-project-meter">
            <UProgress :model-value="project.meter.value" size="xs" class="flex-1" aria-hidden="true" />
            <span class="text-xs tabular-nums">{{ project.meter.label }}</span>
          </span>
          <span v-if="project.targetDate" class="text-xs text-muted tabular-nums">{{ project.targetDate }}</span>
        </NuxtLink>
      </li>
    </ul>
    <p v-else class="kitman-vision-none">No {{ missionCopy.plural }} yet. <NuxtLink :to="card.to" class="underline">Add one</NuxtLink> to follow its progress here.</p>
  </section>
</template>
