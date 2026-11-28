<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { claimReleaseAtom, claimsAtom } from '~/utils/settings-atoms'

const props = defineProps<{ readonly workspaceId: string }>()

const claims = useAtomValue(() => claimsAtom(props.workspaceId))

const read = computed(() => readValue(readView(claims.value)))

const reasons = reactive<Record<string, string>>({})

const { run, pending, failure } = useAtomAction(() => claimReleaseAtom(props.workspaceId))

async function release(resource: string) {
  if (await run({ resource, reason: (reasons[resource] ?? '').trim() })) reasons[resource] = ''
}
</script>

<template>
  <div class="mt-4">
    <ul class="kitman-settings-list" aria-label="Held resources">
      <li v-for="claim in read?.items ?? []" :key="claim.resource">
        <div>
          <strong class="font-mono">{{ claim.resource }}</strong>
          <span>
            <NuxtLink :to="`/runs/${claim.runId}`" class="underline">{{ claim.loopId }}</NuxtLink>
            · {{ claim.runStatus }} · claimed <CommonTimestamp :at="claim.claimedAt" />
            <template v-if="claim.waiting.length"> · {{ claim.waiting.length }} waiting</template>
          </span>
          <span v-if="claim.keptAt" class="text-warning">Kept after it {{ claim.runStatus }}: {{ claim.keptReason ?? 'no reason given' }}</span>
        </div>
        <form class="flex items-end gap-2" @submit.prevent="release(claim.resource)">
          <UInput v-model="reasons[claim.resource]" size="xs" placeholder="Why let it go" :aria-label="`Why let ${claim.resource} go`" />
          <UButton
            type="submit"
            label="Release"
            size="xs"
            color="warning"
            variant="ghost"
            :loading="pending"
            :disabled="!(reasons[claim.resource] ?? '').trim()"
          />
        </form>
      </li>
      <li v-if="read && read.items.length === 0" class="text-sm text-muted">No resources are held.</li>
    </ul>
    <UAlert v-if="failure" class="mt-3" color="error" variant="soft" title="Not released" :description="failure" role="alert" />
  </div>
</template>
