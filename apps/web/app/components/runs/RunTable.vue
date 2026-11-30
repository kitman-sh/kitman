<script setup lang="ts">
import type { RunListRow } from '~/utils/run-list'

const { withLoop = true } = defineProps<{
  readonly rows: readonly RunListRow[]
  readonly labelledby: string
  readonly busy: boolean
  readonly withLoop?: boolean
}>()
</script>

<template>
  <div class="kitman-runs-frame">
    <table class="kitman-runs" :aria-labelledby="labelledby" :aria-busy="busy">
      <thead>
        <tr>
          <th scope="col">Status</th>
          <th scope="col">Run</th>
          <th v-if="withLoop" scope="col" class="kitman-runs-loop">Loop</th>
          <th scope="col" class="kitman-runs-mini">Steps</th>
          <th scope="col" class="kitman-runs-duration">Time</th>
          <th scope="col" class="kitman-runs-started">Started</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="row.id">
          <td class="kitman-runs-status">
            <span class="kitman-runs-pills">
              <RunsRunStatusPill :status="row.status" />
              <UBadge v-if="row.retried" color="neutral" variant="outline" icon="i-lucide-rotate-ccw" label="Retried" />
            </span>
          </td>
          <td class="kitman-runs-title">
            <NuxtLink :to="row.to" data-run-link>
              <span v-if="row.key" class="kitman-runs-key">{{ row.key }}</span>{{ row.title }}
            </NuxtLink>
            <p v-if="row.whatNow" class="kitman-runs-sub">{{ row.whatNow }}</p>
          </td>
          <td v-if="withLoop" class="kitman-runs-loop">{{ row.loop }}</td>
          <td class="kitman-runs-mini"><RunsRunStepsSummary :steps="row.steps" :graph="row.miniGraph" /></td>
          <td class="kitman-runs-duration kitman-runs-num">
            {{ row.duration }}<span v-if="row.timeNote" class="kitman-runs-queue">{{ ` ${row.timeNote}` }}</span>
          </td>
          <td class="kitman-runs-started kitman-runs-num">
            <CommonTimestamp :at="row.startedAt" />
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
