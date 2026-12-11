<script setup lang="ts">
import { injectRegistry } from '@effect/atom-vue'
import { pmShowAtom, pmShowKey, requestProposalsAtom, startPmAtom, stopPmAtom, type PmSubjectRef } from '~/utils/pm'

const props = defineProps<PmSubjectRef>()

const start = useAtomAction(startPmAtom)

const stop = useAtomAction(stopPmAtom)

const proposalsRequest = useAtomAction(requestProposalsAtom)

const message = ref<string>()

const registry = injectRegistry()

const refreshPanel = () => registry.refresh(pmShowAtom(pmShowKey(props)))

const failure = computed(() => start.failure.value || stop.failure.value || proposalsRequest.failure.value)

// One key until the PM is turned off, so a repeated click returns the same PM Run.
let idempotencyKey = crypto.randomUUID()

async function turnOn() {
  if (await start.run({ ...props, idempotencyKey })) {
    message.value = `PM on: Run ${start.value.value?.runId}`
    refreshPanel()
  }
}

async function askForProposals() {
  if (await proposalsRequest.run({ workspaceId: props.workspaceId, id: props.id })) message.value = 'Asked the PM to shape'
}

async function turnOff() {
  if (await stop.run({ ...props })) {
    idempotencyKey = crypto.randomUUID()
    message.value = `PM off: Run ${stop.value.value?.runId} ${stop.value.value?.status}`
    refreshPanel()
  }
}
</script>

<template>
  <div class="flex flex-wrap items-center gap-2">
    <UButton size="sm" icon="i-lucide-bot" :loading="start.pending.value" @click="turnOn">Turn on PM</UButton>
    <UButton size="sm" color="neutral" variant="outline" :loading="stop.pending.value" @click="turnOff">Turn off PM</UButton>
    <UButton
      v-if="kind === 'vision'"
      size="sm"
      color="neutral"
      variant="outline"
      icon="i-lucide-list-ordered"
      :loading="proposalsRequest.pending.value"
      @click="askForProposals"
      >Ask PM to shape</UButton
    >
    <span v-if="message" class="text-sm text-muted" role="status">{{ message }}</span>
    <span v-if="failure" class="text-sm text-error" role="alert">{{ failure }}</span>
  </div>
</template>
