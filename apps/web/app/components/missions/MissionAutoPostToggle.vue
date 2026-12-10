<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { isWorkspaceAdmin } from '~~/shared/types/settings'
import { readView } from '~/utils/kitman-atoms'
import { missionAutoPostAtom, setMissionAutoPostAtom } from '~/utils/missions'

const props = defineProps<{ workspaceId: string; projectId: string; leadId?: string | undefined }>()

const read = useAtomValue(() => missionAutoPostAtom(props.workspaceId)(props.projectId))

const view = computed(() => readView(read.value))

const set = useAtomAction(setMissionAutoPostAtom)

const people = useWorkspacePeople(() => props.workspaceId)

const authSession = useAuthSessionQuery(computed(() => props.workspaceId))

// The server also refuses anyone else; an admin must see the Mission, which showing this page already means.
const canChange = computed(() => {
  const me = authSession.data.value

  return me?.actorType === 'human' && (me.userId === props.leadId || isWorkspaceAdmin(me))
})

const nameOf = (userId: string) => people.value.find(person => person.id === userId)?.name ?? 'Someone'

const current = computed(() => (view.value.state === 'loading' || view.value.state === 'failed' ? undefined : view.value.value))

const toggle = (on: boolean) => set.run({ workspaceId: props.workspaceId, projectId: props.projectId, on })
</script>

<template>
  <div v-if="canChange || current?.on" class="flex flex-wrap items-center gap-2">
    <USwitch
      v-if="canChange"
      label="PM posts Updates without approval"
      :model-value="current?.on ?? false"
      :disabled="current === undefined"
      :loading="set.pending.value"
      @update:model-value="toggle"
    />
    <span v-else class="text-sm">PM posts Updates without approval</span>
    <span v-if="current?.on && current.grantedBy" class="text-sm text-muted" role="status">
      Allowed by {{ nameOf(current.grantedBy) }}
    </span>
    <span v-if="set.failure.value" class="text-sm text-error" role="alert">{{ set.failure.value }}</span>
  </div>
</template>
