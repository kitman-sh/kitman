<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomValue } from '@effect/atom-vue'
import type { Project } from '@kitman-sh/sdk/effect'
import { visionPath, visionsAtom, linkVisionMissionAtom, unlinkVisionMissionAtom } from '~/utils/visions'
import { readValue, readView } from '~/utils/kitman-atoms'

const props = defineProps<{
  workspaceId: string
  projectId: string
  visionId?: string | undefined
  removedVisionLinks: Project['removedVisionLinks']
}>()

const visions = useAtomValue(() => visionsAtom(props.workspaceId))

const all = computed(() => readValue(readView(visions.value))?.items ?? [])

const served = computed(() => all.value.find(vision => vision.id === props.visionId))

const choices = computed(() =>
  all.value.filter(vision => vision.id !== props.visionId).map(vision => ({ label: vision.name, value: vision.id }))
)

const link = useAtomAction(linkVisionMissionAtom)

const unlink = useAtomAction(unlinkVisionMissionAtom)

const failure = computed(() => link.failure.value || unlink.failure.value)

const of = (visionId: string) => ({ workspaceId: props.workspaceId, visionId, projectId: props.projectId })
</script>

<template>
  <section class="space-y-2" aria-labelledby="project-vision">
    <h2 id="project-vision" class="text-sm font-medium">Vision</h2>
    <UAlert v-if="failure" color="error" variant="soft" icon="i-lucide-circle-alert" title="Not saved" :description="failure" role="alert" />
    <div class="flex flex-wrap items-center gap-2">
      <UBadge v-if="served" color="neutral" variant="soft" icon="i-lucide-flag" class="gap-1.5">
        <NuxtLink :to="visionPath(served.id)" class="hover:underline">{{ served.name }}</NuxtLink>
        <UButton
          size="xs"
          color="neutral"
          variant="link"
          icon="i-lucide-x"
          class="p-0"
          :aria-label="`Stop serving ${served.name}`"
          :disabled="unlink.pending.value"
          :title="unlink.pending.value ? 'Wait until the Vision is taken off' : undefined"
          @click="unlink.run(of(served.id))"
        />
      </UBadge>
      <USelectMenu
        v-if="choices.length > 0"
        :items="choices"
        value-key="value"
        variant="none"
        :ui="{ base: 'p-0', trailing: 'hidden' }"
        :search-input="{ placeholder: 'Find a Vision…' }"
        :aria-label="served ? 'Serve another Vision instead' : 'Serve a Vision'"
        @update:model-value="link.run(of(String($event)))"
      >
        <UButton
          size="xs"
          color="neutral"
          variant="outline"
          :icon="served ? 'i-lucide-replace' : 'i-lucide-plus'"
          :label="served ? 'Change Vision' : 'Serve a Vision'"
        />
      </USelectMenu>
      <p v-if="choices.length > 0 && !served" id="project-vision-replaces" class="text-xs text-muted">
        A {{ missionCopy.noun }} serves one Vision; choosing one replaces any it serves.
      </p>
      <p v-else-if="!served" class="text-sm text-muted">
        No Visions yet. <NuxtLink to="/visions" class="underline">Make one</NuxtLink> for this {{ missionCopy.noun }} to serve.
      </p>
    </div>
    <div v-if="removedVisionLinks.length > 0" class="space-y-1">
      <h3 id="project-removed-visions" class="text-xs text-muted">Removed when a {{ missionCopy.noun }} came to serve one Vision</h3>
      <ul class="flex flex-wrap gap-2" aria-labelledby="project-removed-visions">
        <li v-for="removed in removedVisionLinks" :key="removed.visionId">
          <UBadge color="neutral" variant="outline" icon="i-lucide-unlink">
            <NuxtLink :to="visionPath(removed.visionId)" class="hover:underline">{{ removed.visionName }}</NuxtLink>
          </UBadge>
        </li>
      </ul>
    </div>
  </section>
</template>
