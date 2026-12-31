<script setup lang="ts">
import type { Runner, RunnerReplicaEmbedderReport } from '@kitman/core'

const props = defineProps<{ readonly runner: Runner }>()

const status = useRunnerEmbeddersQuery(computed(() => props.runner.id))

const replicas = computed(() => status.data.value?.replicas ?? [])

const hasOnlineReplica = computed(() => replicas.value.some(replica => replica.online))

const routeLabel = (embedder: RunnerReplicaEmbedderReport) =>
  embedder.route.kind === 'runner_host'
    ? `On runner host (${embedder.route.host})`
    : `Network (${embedder.route.host})`
</script>

<template>
  <section aria-labelledby="runner-embedders-heading" class="space-y-3">
    <div>
      <h3 id="runner-embedders-heading" class="text-base font-semibold text-highlighted">Embedders</h3>
      <p class="mt-1 text-sm text-muted">
        Reported by each replica from its local embedders file. Kitman never calls an embeddings provider or holds
        provider keys.
      </p>
    </div>

    <p v-if="status.error.value" role="alert" class="text-sm text-error">
      Could not load embedder reports: {{ status.error.value.message }}
    </p>
    <p v-else-if="status.isPending.value" class="text-sm text-muted">Loading embedder reports…</p>
    <template v-else>
      <p v-if="replicas.length === 0" class="text-sm text-muted">No replicas registered.</p>
      <template v-else>
        <p v-if="!hasOnlineReplica" class="text-sm text-warning">No replicas are online.</p>
        <div
          v-for="replica in replicas"
          :key="replica.replicaId"
          class="space-y-2 rounded-md border border-default p-3 text-sm"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="font-medium text-highlighted">{{ replica.replicaName }}</span>
            <UBadge :color="replica.online ? 'success' : 'neutral'" variant="soft" size="xs">
              {{ replica.online ? 'Online' : 'Offline' }}
            </UBadge>
          </div>
          <p v-if="replica.embedders.length === 0" class="text-muted">No embedders reported.</p>
          <ul v-else class="space-y-2">
            <li
              v-for="embedder in replica.embedders"
              :key="`${replica.replicaId}:${embedder.spaceKey}:${embedder.route.host}`"
              class="space-y-0.5 border-l-2 border-default pl-3"
            >
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-highlighted">{{ embedder.model }}</span>
                <span class="text-muted">{{ embedder.revision }}</span>
                <UBadge :color="embedder.status === 'available' ? 'success' : 'warning'" variant="soft" size="xs">
                  {{ embedder.status }}
                </UBadge>
              </div>
              <p class="text-muted">
                Route: {{ routeLabel(embedder) }} · {{ embedder.dimensions }} dimensions · max {{ embedder.maxInputs }} inputs
              </p>
              <p v-if="embedder.reason" class="text-warning">{{ embedder.reason }}</p>
            </li>
          </ul>
        </div>
      </template>
    </template>
  </section>
</template>
