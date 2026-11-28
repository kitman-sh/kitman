<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import PresenceStack from '~/components/presence/PresenceStack.vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { teamAtom } from '~/utils/team-atoms'

const props = defineProps<{ workspaceId: string; taskId: string; teamId: string }>()

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.teamId))

const nameOf = (actorId: string) => {
  const detail = readValue(readView(team.value))

  return [...(detail?.members ?? []), ...(detail?.nonMembers ?? [])].find(person => person.id === actorId)?.name
}

const live = useKitmanLive()

const presence = usePresence()

watch(
  [live.isTransportReady, () => props.workspaceId, () => props.taskId],
  ([ready, workspaceId, taskId], _, onCleanup) => {
    if (!ready) return
    const scope = { kind: 'task' as const, workspaceId, taskId }

    void presence.subscribe({ scope }).catch(() => undefined)
    void presence.publish('viewing_task', { scope, subjectId: taskId }).catch(() => undefined)

    onCleanup(() => void presence.close())
  },
  { immediate: true }
)

const me = useSignedInPersonId(toRef(props, 'workspaceId'))

const others = computed(() =>
  presence.entries.value.filter(
    entry => entry.clientInstanceId !== live.clientInstanceId.value && entry.actorId !== me.value
  )
)
</script>

<template>
  <span><PresenceStack :entries="others" :name-of="nameOf" /></span>
</template>
