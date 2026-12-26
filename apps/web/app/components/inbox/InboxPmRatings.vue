<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import PmRatings from '~/components/pm/PmRatings.vue'
import { inboxRunAtom } from '~/utils/inbox-atoms'
import { readValue, readView } from '~/utils/kitman-atoms'

const props = defineProps<{ runId: string; userId: string }>()

const run = useAtomValue(() => inboxRunAtom(props.runId))

const questions = computed(() => readValue(readView(run.value))?.shown.questions ?? [])
</script>

<template>
  <PmRatings :questions="questions" :user-id="userId" />
</template>
