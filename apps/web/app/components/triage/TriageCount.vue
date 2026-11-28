<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import NavCount from '~/components/shell/NavCount.vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { triageAtom } from '~/utils/triage-atoms'

/** One Team's Triage, or every Team of mine when `teamId` is left out. */
const props = defineProps<{ workspaceId: string; teamId?: string }>()

const list = useAtomValue(() => triageAtom(props.workspaceId)(props.teamId ?? '')(false))

const waiting = computed(() => readValue(readView(list.value))?.items.length ?? 0)
</script>

<template>
  <NavCount :count="waiting" noun="waiting in Triage" />
</template>
