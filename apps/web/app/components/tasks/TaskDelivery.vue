<script setup lang="ts">
import type { TeamTask } from '@kitman-sh/sdk/effect'
import {
  changeDeliveryLead,
  deliveryIcon,
  deliveryStatusLabel,
  failedReleaseEnding,
  latestFailedReleaseOf,
  prereleasesOf,
  runsOn
} from '~/utils/task-delivery'
import TaskChangeRevert from './TaskChangeRevert.vue'

/** With `workspaceId`, each merged change offers Revert. */
const props = defineProps<{ task: TeamTask; workspaceId?: string }>()

const rows = computed(() =>
  (props.task.delivery?.changeRequests ?? []).map(change => ({
    change,
    failedRelease: latestFailedReleaseOf(change)
  }))
)
</script>

<template>
  <section v-if="task.delivery" aria-labelledby="task-delivery" class="space-y-2">
    <div class="flex items-center gap-2">
      <h2 id="task-delivery" class="text-sm font-semibold">Where it is</h2>
      <span class="text-xs text-muted">{{ deliveryStatusLabel(task.delivery) }}</span>
    </div>
    <ul class="space-y-2">
      <li
        v-for="{ change, failedRelease } in rows"
        :key="change.changeRequestId"
        class="space-y-1 text-sm"
        :data-change-delivery="change.status"
      >
        <div class="flex min-w-0 items-center gap-2">
          <UIcon
            :name="deliveryIcon(change.status === 'reverted')"
            class="size-4 shrink-0 text-muted"
            aria-hidden="true"
          />
          <span class="font-mono text-xs text-muted">{{ change.repository }}</span>
          <a :href="change.url" target="_blank" rel="noopener" class="min-w-0 truncate hover:underline">
            #{{ change.number }} {{ change.title }}
          </a>
          <TaskChangeRevert v-if="workspaceId" :workspace-id="workspaceId" :task="task" :change="change" class="ms-auto" />
        </div>
        <p class="ps-6 text-muted first-letter:uppercase">
          {{ changeDeliveryLead(change) }}
          <template v-if="change.status === 'released' && change.release">
            <a v-if="change.release.url" :href="change.release.url" target="_blank" rel="noopener" class="underline">
              {{ change.release.version }}
            </a>
            <span v-else>{{ change.release.version }}</span>
          </template>
          <template v-else-if="failedRelease">
            — latest release
            <NuxtLink
              :to="`/runs/${encodeURIComponent(failedRelease.runId)}`"
              class="underline"
              data-failed-release
            >
              {{ failedRelease.tag ?? 'Run' }}
            </NuxtLink>
            {{ failedReleaseEnding(failedRelease) }}
          </template>
        </p>
        <p v-if="prereleasesOf(change).length > 0" class="flex flex-wrap items-center gap-1 ps-6 text-xs text-muted">
          <span>Prereleases:</span>
          <template v-for="prerelease in prereleasesOf(change)" :key="prerelease.id">
            <a
              v-if="prerelease.url"
              :href="prerelease.url"
              target="_blank"
              rel="noopener"
              class="kitman-label-chip hover:underline"
            >
              {{ prerelease.version }}
            </a>
            <span v-else class="kitman-label-chip">{{ prerelease.version }}</span>
          </template>
        </p>
        <p
          v-if="change.deployTargets.length > 0"
          class="flex flex-wrap items-center gap-1 ps-6 text-xs text-muted"
          data-deploy-targets
        >
          <span class="first-letter:uppercase">{{ runsOn(change) }}:</span>
          <span v-for="{ target, tag } in change.deployTargets" :key="target" class="kitman-label-chip">
            {{ target }} {{ tag }}
          </span>
        </p>
      </li>
    </ul>
  </section>
</template>
