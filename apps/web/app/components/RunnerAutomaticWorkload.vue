<script setup lang="ts">
import type { Runner } from '@kitman/core'
import {
  formatRoomDelta,
  formatRoomMemorySum,
  isShortRoomWindow,
  maxShownRoomItems,
  roomHeldSummary,
  roomHiddenLine,
  roomItemLabel,
  roomItemReasons,
  roomItemSubline,
  roomOtherBackendTitle,
  runsAutomaticWorkload
} from '~~/shared/types/runner-room'

const props = defineProps<{ readonly runner: Runner }>()

const enabled = computed(() => runsAutomaticWorkload(props.runner))

const roomQuery = useRunnerRoomQuery(
  computed(() => props.runner.id),
  { enabled }
)

const now = useNow({ interval: 60_000 })

const room = computed(() => roomQuery.data.value)

const noticeDescription = computed(() => {
  const base = 'This is a comparison. The set numbers still decide what starts and when.'

  return room.value?.note ? `${base} ${room.value.note}` : base
})

const shortWindow = computed(() => room.value !== undefined && isShortRoomWindow(room.value, now.value.getTime()))

const heldSummary = computed(() => (room.value === undefined ? undefined : roomHeldSummary(room.value)))

const shownItems = computed(() => (room.value?.items ?? []).slice(0, maxShownRoomItems))

const truncatedCount = computed(() =>
  room.value === undefined ? 0 : Math.max(0, room.value.items.length - shownItems.value.length)
)

const hasRows = computed(() => room.value !== undefined && (room.value.items.length > 0 || room.value.hidden > 0))
</script>

<template>
  <section v-if="enabled" aria-labelledby="runner-room-heading" class="space-y-4">
    <div>
      <h3 id="runner-room-heading" class="text-base font-semibold text-highlighted">Automatic workload</h3>
      <p v-if="room" class="mt-1 text-sm text-muted">
        <template v-if="shortWindow">
          Recording since <CommonTimestamp :at="room.since" /> (less than a day of records).
        </template>
        <template v-else>
          Last {{ room.days }} day{{ room.days === 1 ? '' : 's' }}.
        </template>
      </p>
    </div>

    <UAlert
      color="neutral"
      variant="subtle"
      icon="i-lucide-info"
      title="Comparison only"
      :description="noticeDescription"
    />

    <div v-if="roomQuery.isPending.value" class="space-y-3" aria-label="Loading automatic workload" aria-busy="true">
      <USkeleton class="h-12" />
      <USkeleton class="h-24" />
    </div>

    <UAlert
      v-else-if="roomQuery.isError.value"
      color="error"
      variant="soft"
      title="Automatic workload failed to load"
      :description="roomQuery.error.value?.message"
    >
      <template #actions>
        <UButton label="Retry" color="error" variant="outline" @click="roomQuery.refetch()" />
      </template>
    </UAlert>

    <template v-else-if="room">
      <div v-if="!hasRows" class="rounded-md border border-default p-4 text-sm text-muted" role="status">
        <template v-if="shortWindow">
          No Work Units recorded yet. Recording since <CommonTimestamp :at="room.since" />.
        </template>
        <template v-else>
          No Work Units recorded in the last {{ room.days }} day{{ room.days === 1 ? '' : 's' }}.
        </template>
      </div>

      <template v-else>
        <dl class="runner-room-facts">
          <div>
            <dt>Median start difference</dt>
            <dd>{{ formatRoomDelta(room.earlierOrLaterMedianMillis) }}</dd>
          </div>
          <div>
            <dt>Held by auto</dt>
            <dd>
              <span>{{ room.heldCount }}</span>
              <span v-if="heldSummary" class="block text-xs font-normal text-muted">{{ heldSummary }}</span>
            </dd>
          </div>
          <div>
            <dt>Highest memory used</dt>
            <dd>{{ formatRoomMemorySum(room.highestReal) }}</dd>
          </div>
          <div>
            <dt>Highest memory reserved</dt>
            <dd>
              <span>{{ formatRoomMemorySum(room.highestExpected) }}</span>
              <span v-if="room.usedMoreThanReserved > 0" class="block text-xs font-normal text-muted">
                {{ room.usedMoreThanReserved }} Environment{{ room.usedMoreThanReserved === 1 ? '' : 's' }} used more than reserved.
              </span>
            </dd>
          </div>
        </dl>

        <UAlert
          v-if="room.otherBackendCount > 0"
          color="warning"
          variant="soft"
          icon="i-lucide-triangle-alert"
          :title="roomOtherBackendTitle(room.otherBackendCount)"
          description="Counted in reserved memory at default size, and excluded from the highest real memory used sum."
        />

        <div class="kitman-plan-table-wrap">
          <table class="kitman-plan-table runner-room-table">
            <caption class="sr-only">Latest Work Units compared between auto and the set numbers</caption>
            <thead>
              <tr>
                <th scope="col">Work</th>
                <th scope="col">Auto start</th>
                <th scope="col">Started</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in shownItems" :key="item.id">
                <th scope="row" class="runner-room-work">
                  <span>{{ roomItemLabel(item) }}</span>
                  <span v-if="roomItemSubline(item)" class="kitman-plan-sub">{{ roomItemSubline(item) }}</span>
                </th>
                <td class="runner-room-cell">
                  <CommonTimestamp v-if="item.autoStartedAt" :at="item.autoStartedAt" />
                  <span v-else class="text-muted">Not started</span>
                  <span v-for="reason in roomItemReasons(item)" :key="reason" class="kitman-plan-sub">{{ reason }}</span>
                </td>
                <td class="runner-room-cell">
                  <CommonTimestamp v-if="item.startedAt" :at="item.startedAt" />
                  <span v-else class="text-muted">Not started</span>
                  <span v-if="item.differenceMillis !== undefined" class="kitman-plan-sub">
                    {{ formatRoomDelta(item.differenceMillis) }}
                  </span>
                </td>
              </tr>
              <tr v-if="room.hidden > 0">
                <td colspan="3" class="runner-room-cell text-muted">{{ roomHiddenLine(room.hidden) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <p v-if="truncatedCount > 0" class="text-xs text-muted">
          Showing the latest {{ shownItems.length }} of {{ room.items.length }} Work Units.
        </p>
      </template>
    </template>
  </section>
</template>

<style scoped>
.runner-room-facts {
  display: grid;
  gap: 0.75rem 1rem;
  font-size: 0.875rem;
}

@media (min-width: 40rem) {
  .runner-room-facts {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.runner-room-facts dt {
  color: var(--ui-text-muted);
}

.runner-room-facts dd {
  color: var(--ui-text-highlighted);
  font-weight: 500;
}

.runner-room-table tbody th.runner-room-work {
  min-width: 8rem;
  overflow-wrap: anywhere;
}

.runner-room-table td.runner-room-cell {
  white-space: normal;
  vertical-align: top;
}
</style>
