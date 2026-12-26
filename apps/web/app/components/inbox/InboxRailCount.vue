<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import NavCount from '~/components/shell/NavCount.vue'
import { inboxCountsAtom } from '~/utils/inbox-atoms'
import { readValue, readView } from '~/utils/kitman-atoms'

const props = defineProps<{ workspaceId: string; userId: string }>()

const counts = useAtomValue(() => inboxCountsAtom(props.workspaceId)(props.userId))

const unread = computed(() => readValue(readView(counts.value))?.unread ?? 0)
</script>

<template>
  <NavCount :count="unread" noun="unread" ball />
</template>
