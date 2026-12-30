<script setup lang="ts">
const props = defineProps<{ readonly workspaceId: string; readonly runId: string }>()

const headingId = useId()

const query = useRunNetworkHosts(() => props)

const hosts = computed(() => query.data.value?.items ?? [])

const unread = computed(() => query.data.value === undefined && query.isError.value)

const actorName = useActorName(() => props.workspaceId)
</script>

<template>
  <section v-if="hosts.length > 0 || unread" class="grid min-w-0 gap-1 text-sm" :aria-labelledby="headingId" data-run-hosts>
    <h2 :id="headingId" class="font-semibold text-highlighted">Hosts allowed for this Run</h2>
    <p v-if="unread" class="text-warning" role="status">They could not be read.</p>
    <ul v-else class="grid gap-1">
      <li v-for="allowed in hosts" :key="allowed.host" class="flex min-w-0 flex-wrap items-baseline gap-x-3">
        <span class="min-w-0 font-mono [overflow-wrap:anywhere]">{{ allowed.host }}</span>
        <span class="text-muted">
          Allowed by {{ actorName(allowed.addedByActorId, allowed.addedByActorType) }}, <CommonTimestamp :at="allowed.addedAt" />
        </span>
      </li>
    </ul>
  </section>
</template>
