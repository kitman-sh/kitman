<script setup lang="ts">
import type { Initiative } from '@kitman-sh/sdk/effect'
import { initiativeCard } from '~/utils/initiatives'
import { statusLabel } from '~/utils/projects'
import { useMarkdownRendered } from '~/composables/use-markdown-rendered'

const props = defineProps<{ initiative: Initiative; nameOf: (userId: string | undefined) => string | undefined }>()

const card = computed(() => initiativeCard(props.initiative))

const owner = computed(() => props.nameOf(props.initiative.ownerId))

const headingId = computed(() => `initiative-${props.initiative.id}`)

const descriptionId = computed(() => `initiative-${props.initiative.id}-description`)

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

watch(() => props.initiative.description, measureRendered)

watch(expanded, measureRendered)
</script>

<template>
  <section class="kitman-initiative-card" :aria-labelledby="headingId">
    <div class="kitman-initiative-head">
      <div class="kitman-initiative-title">
        <h2 :id="headingId">
          <NuxtLink :to="card.to" class="hover:underline">{{ initiative.name }}</NuxtLink>
        </h2>
        <UBadge :label="statusLabel(initiative.status)" color="neutral" variant="soft" />
        <span v-if="owner" class="kitman-initiative-owner">
          <UAvatar :alt="owner" size="2xs" />
          <span>{{ owner }}</span>
        </span>
        <span v-if="initiative.targetDate" class="text-sm text-muted tabular-nums">
          Target {{ initiative.targetDate }}
        </span>
      </div>
      <div v-if="initiative.description">
        <div :id="descriptionId" ref="description" :class="{ 'line-clamp-3': !expanded }">
          <MarkdownText :text="initiative.description" class="text-sm text-muted" />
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
      <div class="kitman-initiative-rollup">
        <div v-if="card.meter" class="kitman-initiative-meter">
          <UProgress
            :model-value="card.meter.value"
            size="sm"
            class="flex-1"
            :aria-label="`${initiative.name}: ${card.meter.counts}`"
          />
          <span class="text-sm tabular-nums">{{ card.meter.label }} · {{ card.meter.counts }}</span>
        </div>
        <ul v-if="card.health.length > 0" class="kitman-initiative-health" aria-label="Project health">
          <li v-for="chip in card.health" :key="chip.health">
            <UBadge :label="chip.label" :color="chip.color" variant="soft" />
          </li>
        </ul>
      </div>
    </div>
    <ul v-if="card.projects.length > 0" class="kitman-initiative-projects" :aria-label="`${initiative.name} Projects`">
      <li v-for="project in card.projects" :key="project.id">
        <NuxtLink :to="project.to" class="kitman-initiative-project">
          <UIcon name="i-lucide-box" class="size-4 shrink-0 text-muted" />
          <span class="kitman-initiative-project-name">{{ project.name }}</span>
          <UBadge :label="project.health.label" :color="project.health.color" variant="soft" />
          <span class="kitman-initiative-meter kitman-initiative-project-meter">
            <UProgress :model-value="project.meter.value" size="xs" class="flex-1" aria-hidden="true" />
            <span class="text-xs tabular-nums">{{ project.meter.label }}</span>
          </span>
          <span v-if="project.targetDate" class="text-xs text-muted tabular-nums">{{ project.targetDate }}</span>
        </NuxtLink>
      </li>
    </ul>
    <p v-else class="kitman-initiative-none">No Projects yet. <NuxtLink :to="card.to" class="underline">Add one</NuxtLink> to follow its progress here.</p>
  </section>
</template>
