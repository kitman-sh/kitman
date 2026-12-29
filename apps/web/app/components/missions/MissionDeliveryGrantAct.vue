<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { deliveryActLabels, deliveryOutcomeChips, type DeliveryGrantAct } from '~/utils/missions'
import { changeRequestAtom, changeRequestReference } from '~/utils/releases'

const props = defineProps<{ workspaceId: string; act: DeliveryGrantAct; nameOf: (userId: string) => string }>()

const changeRequestRead = useAtomValue(() => changeRequestAtom(`${props.workspaceId}/${props.act.changeRequestId ?? ''}`))

const changeRequestView = computed(() => readView(changeRequestRead.value))

const changeRequest = computed(() => readValue(changeRequestView.value))

const outcome = computed(() => deliveryOutcomeChips[props.act.outcome])
</script>

<template>
  <li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm" :data-act="act.id">
    <UBadge color="neutral" variant="outline" :label="deliveryActLabels[act.act]" />
    <span class="min-w-0 [overflow-wrap:anywhere]" data-act-subject>
      <template v-if="act.act === 'merge'">
        <ULink v-if="changeRequest" :to="changeRequest.url" target="_blank" class="underline">
          {{ changeRequestReference({ provider: changeRequest.provider, number: changeRequest.externalId }) }} {{ changeRequest.title }}
        </ULink>
        <template v-else-if="act.changeRequestId === undefined">ChangeRequest not recorded</template>
        <template v-else-if="changeRequestView.state === 'loading'">Reading the ChangeRequest…</template>
        <template v-else>ChangeRequest {{ act.changeRequestId }}</template>
      </template>
      <template v-else-if="act.act === 'tag'">{{ act.tag ?? 'Tag not recorded' }}</template>
      <template v-else>
        <template v-if="act.tag">{{ act.tag }} to </template>{{ act.deployTarget ?? 'a Deploy Target not recorded' }}
      </template>
    </span>
    <UBadge :color="outcome.color" variant="soft" :label="outcome.label" />
    <span class="flex flex-wrap items-center gap-x-3 text-muted sm:ms-auto">
      <span>{{ act.grantedBy ? `Allowed by ${nameOf(act.grantedBy)}` : 'No active grant' }}</span>
      <CommonTimestamp :at="act.actedAt" />
      <NuxtLink v-if="act.runId" :to="`/runs/${encodeURIComponent(act.runId)}`" class="underline">Run</NuxtLink>
    </span>
    <p v-if="act.detail" class="basis-full text-muted [overflow-wrap:anywhere]">{{ act.detail }}</p>
  </li>
</template>
