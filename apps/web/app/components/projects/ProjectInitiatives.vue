<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import {
  initiativePath,
  initiativesAtom,
  linkInitiativeProjectAtom,
  unlinkInitiativeProjectAtom
} from '~/utils/initiatives'
import { readValue, readView } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string; projectId: string }>()

const initiatives = useAtomValue(() => initiativesAtom(props.workspaceId))

const all = computed(() => readValue(readView(initiatives.value))?.items ?? [])

const linked = computed(() =>
  all.value.filter(initiative => initiative.projects.some(project => project.id === props.projectId))
)

const linkable = computed(() =>
  all.value
    .filter(initiative => !linked.value.includes(initiative))
    .map(initiative => ({ label: initiative.name, value: initiative.id }))
)

const link = useAtomAction(linkInitiativeProjectAtom)

const unlink = useAtomAction(unlinkInitiativeProjectAtom)

const failure = computed(() => link.failure.value || unlink.failure.value)

const of = (initiativeId: string) => ({ workspaceId: props.workspaceId, initiativeId, projectId: props.projectId })
</script>

<template>
  <section class="space-y-2" aria-labelledby="project-initiatives">
    <h2 id="project-initiatives" class="text-sm font-medium">Initiatives</h2>
    <UAlert v-if="failure" color="error" variant="soft" icon="i-lucide-circle-alert" title="Not saved" :description="failure" role="alert" />
    <ul class="flex flex-wrap items-center gap-2">
      <li v-for="initiative in linked" :key="initiative.id">
        <UBadge color="neutral" variant="soft" icon="i-lucide-flag" class="gap-1.5">
          <NuxtLink :to="initiativePath(initiative.id)" class="hover:underline">{{ initiative.name }}</NuxtLink>
          <UButton
            size="xs"
            color="neutral"
            variant="link"
            icon="i-lucide-x"
            class="p-0"
            :aria-label="`Take this Project out of ${initiative.name}`"
            :disabled="unlink.pending.value"
            :title="unlink.pending.value ? 'Wait until the Initiative is taken off' : undefined"
            @click="unlink.run(of(initiative.id))"
          />
        </UBadge>
      </li>
      <li v-if="linkable.length > 0">
        <USelectMenu
          :items="linkable"
          value-key="value"
          :search-input="{ placeholder: 'Find an Initiative…' }"
          aria-label="Link to an Initiative"
          @update:model-value="link.run(of(String($event)))"
        >
          <UButton size="xs" color="neutral" variant="outline" icon="i-lucide-plus" label="Link to an Initiative" />
        </USelectMenu>
      </li>
      <li v-else-if="linked.length === 0" class="text-sm text-muted">
        No Initiatives yet. <NuxtLink to="/initiatives" class="underline">Make one</NuxtLink> to group this Project.
      </li>
    </ul>
  </section>
</template>
