<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  auditActionFilterOptions,
  auditEventCountLabel,
  auditReach,
  auditWindowState,
  filterAuditEvents,
  presentAuditEvent,
  type AuditSearchFilters
} from '~~/shared/types/audit-search'
import { auditTaskTitlesAtom } from '~/utils/audit-atoms'
import { auditLogRows, auditTaskIds } from '~/utils/audit-log'
import { readValue, readView } from '~/utils/kitman-atoms'
import { hasRouteQueryChanges, normalizeRouteQuery } from '~/utils/route-query'

const selectedWorkspaceId = useSelectedWorkspaceId()

const route = useRoute()

const router = useRouter()

const entityType = ref('')

const entityId = ref('')

const action = ref('')

const actorType = ref('all')

const actorId = ref('')

const search = ref('')

const date = ref<AuditSearchFilters['date']>('all')

const auditAnyFilterValue = '__all__'

const optionAction = ref('')

const optionActorType = ref('')

const optionActorId = ref('')

const auditActorTypes = ['all', 'human', 'delegated_agent', 'agent'] as const

const auditDates = ['all', '24h', '7d', '30d'] as const

const me = useAuthSessionQuery(selectedWorkspaceId)

const reach = computed(() =>
  me.data.value === undefined && !me.isError.value
    ? undefined
    : auditReach(me.data.value, { type: entityType.value, id: entityId.value })
)

const onlyMine = computed(() => reach.value === undefined ? undefined : reach.value === 'mine')

const optionEntityType = computed(() => reach.value === 'task' ? entityType.value : '')

const optionEntityId = computed(() => reach.value === 'task' ? entityId.value : '')

const audit = useAuditSearchQuery({
  workspaceId: selectedWorkspaceId,
  mine: onlyMine,
  entityType,
  entityId,
  action,
  actorType,
  actorId,
  search,
  date
})

const auditFilterOptionsSource = useAuditSearchQuery({
  workspaceId: selectedWorkspaceId,
  mine: onlyMine,
  entityType: optionEntityType,
  entityId: optionEntityId,
  action: optionAction,
  actorType: optionActorType,
  actorId: optionActorId
})

const teamDirectory = useTeamDirectoryQuery(selectedWorkspaceId)

const auditFilterEvents = computed(() => auditFilterOptionsSource.data.value ?? audit.data.value ?? [])

const auditTaskIdsKey = computed(() => auditTaskIds(audit.data.value ?? []).toSorted().join(','))

const auditTasks = useAtomValue(() => auditTaskTitlesAtom(selectedWorkspaceId.value)(auditTaskIdsKey.value))

const people = useWorkspacePeople(() => selectedWorkspaceId.value)

const auditLookup = computed(() => ({
  tasks: readValue(readView(auditTasks.value)) ?? [],
  teams: teamDirectory.data.value ?? [],
  people: people.value
}))

const filtersDisabled = computed(() => !selectedWorkspaceId.value)

const actionOptions = computed(() => withAnyOption('Any action', auditActionFilterOptions(auditFilterEvents.value), action.value))

const selectedActionFilter = auditSelectModel(action)

const hasActiveFilters = computed(() =>
  Boolean(entityType.value || entityId.value || action.value || actorId.value || search.value)
  || actorType.value !== 'all'
  || date.value !== 'all'
)

const filteredEvents = computed(() => filterAuditEvents(audit.data.value ?? [], {
  search: search.value,
  actor: [actorType.value === 'all' ? '' : actorType.value, actorId.value].filter(Boolean).join(' '),
  action: action.value,
  workspace: selectedWorkspaceId.value,
  date: date.value
}, auditLookup.value, me.data.value).map(event => presentAuditEvent(event, me.data.value, auditLookup.value)))

const logRows = computed(() =>
  auditLogRows(filteredEvents.value.map(item => item.event), auditLookup.value, me.data.value)
)

const presentedById = computed(() => new Map(filteredEvents.value.map(item => [item.event.id, item])))

const routeEventId = computed(() => RuntimeType.isString(route.query.event) ? route.query.event : '')

const selectedEvent = computed(() =>
  presentedById.value.get(routeEventId.value) ?? presentedById.value.get(logRows.value[0]?.id ?? '')
)

const selectedEventId = computed(() => selectedEvent.value?.event.id ?? '')

const eventEvidenceExpanded = computed(() => route.query.evidence === selectedEventId.value)

const auditResultsState = computed(() => auditWindowState(filteredEvents.value.length, audit.hasNextPage.value))

const exportState = computed(() => presentAuditEvent((audit.data.value ?? [])[0] ?? {
  id: 'empty',
  workspaceId: selectedWorkspaceId.value,
  actorType: 'human',
  actorId: 'unknown',
  delegatedByUserId: null,
  action: 'audit_viewed',
  entityType: 'workspace',
  entityId: selectedWorkspaceId.value,
  metadata: {},
  createdAt: new Date().toISOString()
}, me.data.value))

const canExport = computed(() => !audit.isError.value && filteredEvents.value.length > 0 && exportState.value.exportAllowed)

let applyingRouteState = false

let pendingAuditQuery: Record<string, string> | null = null

function queryText(key: string) {
  const value = route.query[key]

  return RuntimeType.isString(value) ? value : ''
}

function queryEnum<const Value extends string>(key: string, allowed: readonly Value[], fallback: Value): Value {
  const value = queryText(key)

  return RuntimeType.isOneOf(allowed, value) ? value : fallback
}

function applyAuditRoute() {
  applyingRouteState = true
  entityType.value = queryText('entityType')
  entityId.value = queryText('entityId')
  action.value = queryText('action')
  actorType.value = queryEnum('actorType', auditActorTypes, 'all')
  actorId.value = queryText('actorId')
  search.value = queryText('query')
  date.value = queryEnum('date', auditDates, 'all')
  void nextTick(() => {
    applyingRouteState = false
  })
}

async function replaceAuditRoute(values: Record<string, string | undefined>) {
  const query = { ...(pendingAuditQuery ?? normalizeRouteQuery(route.query)) }

  for (const [key, value] of Object.entries(values)) {
    if (!value || value === 'all') Reflect.deleteProperty(query, key)
    else query[key] = value
  }

  if (!hasRouteQueryChanges(route.query, query)) return

  pendingAuditQuery = query

  try {
    await router.replace({ query })
  } finally {
    if (pendingAuditQuery === query) pendingAuditQuery = null
  }
}

watch(() => route.query, applyAuditRoute, { immediate: true })

watch(
  [entityType, entityId, action, actorType, actorId, search, date],
  () => {
    if (applyingRouteState) return
    void replaceAuditRoute({
      entityType: entityType.value,
      entityId: entityId.value,
      action: action.value,
      actorType: actorType.value,
      actorId: actorId.value,
      query: search.value.trim(),
      date: date.value,
      event: undefined,
      evidence: undefined
    })
  }
)

watch([filteredEvents, routeEventId], () => {
  if (!selectedEvent.value || routeEventId.value === selectedEventId.value) return
  void replaceAuditRoute({ event: selectedEventId.value, evidence: undefined })
}, { immediate: true })

function clearFilters() {
  entityType.value = ''
  entityId.value = ''
  action.value = ''
  actorType.value = 'all'
  actorId.value = ''
  search.value = ''
  date.value = 'all'
}

function selectAuditEvent(eventId: string) {
  void replaceAuditRoute({ event: eventId, evidence: undefined })
}

function toggleAuditEvidence(event: Event) {
  const expanded = event.currentTarget instanceof HTMLDetailsElement && event.currentTarget.open
  void replaceAuditRoute({ evidence: expanded ? selectedEventId.value : undefined })
}

function exportVisibleAudit() {
  if (!exportState.value.exportAllowed) return

  const lines = [
    'createdAt,actor,action,target,summary',
    ...filteredEvents.value.map(item => [
      item.event.createdAt,
      item.actorLabel,
      item.event.action,
      item.targetDetail,
      item.safeSummary
    ].map(value => `"${String(value).replaceAll('"', '""')}"`).join(','))
  ]

  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = `kitman-audit-${selectedWorkspaceId.value}.csv`
  link.click()
  URL.revokeObjectURL(url)
}

function withAnyOption(label: string, options: readonly { label: string, value: string, description?: string }[], currentValue: string) {
  const currentExists = !currentValue || options.some(option => option.value === currentValue)

  return [
    { label, value: auditAnyFilterValue },
    ...options,
    ...(currentExists ? [] : [{ label: 'Linked record', value: currentValue, description: 'Exact id from a linked audit record or URL.' }])
  ]
}

function auditSelectModel(value: Ref<string>) {
  return computed({
    get: () => value.value || auditAnyFilterValue,
    set: (nextValue: string) => {
      value.value = nextValue === auditAnyFilterValue ? '' : nextValue
    }
  })
}
</script>

<template>
      <div class="kitman-control-page">
        <div class="kitman-page-actions">
            <UButton
              icon="i-lucide-download"
              label="Export CSV"
              color="neutral"
              variant="outline"
              :disabled="!canExport"
              :title="exportState.exportReason"
              @click="exportVisibleAudit"
            />
        </div>

        <p v-if="onlyMine" class="text-sm text-muted">What you did here, and what your own agents did for you. A Workspace admin sees everyone's.</p>

        <section class="kitman-filter-row" aria-label="Filter audit history">
          <UInput
            v-model="search"
            icon="i-lucide-search"
            name="audit-search"
            autocomplete="off"
            placeholder="Search actor, action, or target…"
            aria-label="Search audit history"
            :disabled="filtersDisabled"
          />
          <USelect
            v-model="selectedActionFilter"
            :items="actionOptions"
            placeholder="Any action"
            aria-label="Audit action"
            :disabled="filtersDisabled"
          />
          <USelect
            v-model="actorType"
            aria-label="Audit actor type"
            :disabled="filtersDisabled"
            :items="[
              { label: 'Anyone', value: 'all' },
              { label: 'People', value: 'human' },
              { label: 'Delegated agents', value: 'delegated_agent' },
              { label: 'Agents', value: 'agent' }
            ]"
          />
          <USelect
            v-model="date"
            aria-label="Audit date"
            :disabled="filtersDisabled"
            :items="[
              { label: 'Any time', value: 'all' },
              { label: 'Last 24h', value: '24h' },
              { label: 'Last 7 days', value: '7d' },
              { label: 'Last 30 days', value: '30d' }
            ]"
          />
          <UButton
            v-if="entityType && entityId"
            :label="`${entityType} ${entityId}`"
            trailing-icon="i-lucide-x"
            color="neutral"
            variant="subtle"
            :aria-label="`Remove ${entityType} ${entityId} filter`"
            @click="entityType = ''; entityId = ''"
          />
          <UButton
            v-if="hasActiveFilters"
            label="Clear"
            color="neutral"
            variant="ghost"
            @click="clearFilters"
          />
        </section>


        <UAlert
          v-if="audit.isError.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="Audit search failed"
          description="Check the filters and workspace permissions, then retry."
        >
          <template #actions>
            <UButton label="Retry audit search" color="error" variant="soft" @click="audit.refetch()" />
          </template>
        </UAlert>

        <div
          v-if="audit.isPending.value"
          class="space-y-3"
        >
          <USkeleton
            v-for="index in 4"
            :key="index"
            class="h-28 w-full"
          />
        </div>

        <div
          v-else-if="audit.isSuccess.value && auditResultsState !== 'results'"
          class="kitman-empty-ledger"
          role="status"
        >
          <UIcon
            name="i-lucide-scroll-text"
            class="mx-auto size-8 text-muted"
          />
          <p class="mt-3 text-sm font-medium">
            {{ auditResultsState === 'incomplete-empty'
              ? 'No events in the shown audit window match these filters. Load older events to continue searching.'
              : 'No audit events match these filters.' }}
          </p>
        </div>

        <div v-else-if="audit.isSuccess.value && selectedEvent" class="kitman-decision-workspace">
          <aside class="kitman-decision-queue" aria-label="Audit event list">
            <div class="kitman-decision-queue-heading"><div><h2>Events</h2></div><UBadge color="neutral" variant="subtle" :label="auditEventCountLabel(filteredEvents.length, audit.hasNextPage.value)" /></div>
            <div class="kitman-decision-queue-list">
              <button
                v-for="row in logRows"
                :key="row.id"
                type="button"
                class="kitman-decision-queue-item"
                :class="{ 'is-active': row.id === selectedEventId }"
                :aria-current="row.id === selectedEventId ? 'true' : undefined"
                @click="selectAuditEvent(row.id)"
              >
                <span class="kitman-decision-queue-meta"><span>{{ row.did }}</span><UBadge v-if="presentedById.get(row.id)?.riskLabel" :color="presentedById.get(row.id)?.riskTone" variant="subtle" :label="presentedById.get(row.id)?.riskLabel" /></span>
                <strong>{{ row.on }}</strong>
                <span>{{ row.who }} · <CommonTimestamp :at="row.when" /></span>
              </button>
            </div>
            <UButton
              v-if="audit.hasNextPage.value"
              class="m-3"
              icon="i-lucide-chevron-down"
              label="Load older events"
              color="neutral"
              variant="outline"
              :loading="audit.isFetchingNextPage.value"
              :disabled="audit.isFetchingNextPage.value"
              @click="audit.fetchNextPage()"
            />
          </aside>

          <article class="kitman-decision-detail" :aria-labelledby="`audit-${selectedEvent.event.id}-heading`">
            <section class="kitman-record-hero kitman-audit-record-hero">
              <div class="kitman-audit-record-heading">
                <div><p class="kitman-resource-kicker">{{ selectedEvent.actionLabel }} · {{ selectedEvent.event.id }}</p><h2 :id="`audit-${selectedEvent.event.id}-heading`">{{ selectedEvent.targetLabel }}</h2><p>{{ selectedEvent.safeSummary }}</p></div>
                <div class="flex flex-wrap gap-2"><UBadge :color="selectedEvent.actorTone" variant="soft" :label="selectedEvent.actorLabel" /><UBadge v-if="selectedEvent.riskLabel" :color="selectedEvent.riskTone" variant="soft" :label="selectedEvent.riskLabel" /></div>
              </div>
              <dl class="kitman-record-facts">
                <div><dt>Occurred</dt><dd><CommonTimestamp :at="selectedEvent.event.createdAt" /></dd></div>
                <div><dt>Target</dt><dd>{{ selectedEvent.targetDetail }}</dd></div>
                <div><dt>Scope</dt><dd>{{ selectedEvent.scopeSummary }}</dd></div>
              </dl>
            </section>

            <section class="kitman-record-section">
              <div class="flex flex-wrap items-start justify-between gap-4"><div><h3 class="mt-1 text-base font-semibold text-highlighted">Who acted and under whose authority</h3><p class="mt-2 text-sm leading-6 text-muted">{{ selectedEvent.actorDetail }}</p></div><UButton :to="selectedEvent.targetLink" icon="i-lucide-arrow-right" label="Open target" color="neutral" variant="outline" /></div>
              <dl class="kitman-settings-rows mt-5"><template v-if="selectedEvent.throughAgent"><div><dt>In the person's words</dt><dd>“{{ selectedEvent.throughAgent.personsWords }}”</dd></div><div><dt>Agent session</dt><dd>{{ selectedEvent.throughAgent.agentSession ?? 'The agent named none' }}</dd></div></template><div><dt>Action</dt><dd>{{ selectedEvent.actionLabel }}</dd></div><div><dt>Before / after</dt><dd>{{ selectedEvent.beforeAfterSummary }}</dd></div></dl>
            </section>

            <details class="kitman-record-section" :open="eventEvidenceExpanded" @toggle="toggleAuditEvidence">
              <summary class="cursor-pointer font-semibold text-highlighted">Expanded evidence and exact references</summary>
              <dl class="kitman-settings-rows mt-5">
                <div><dt>Event id</dt><dd>{{ selectedEvent.event.id }}</dd></div>
                <div><dt>Actor id</dt><dd>{{ selectedEvent.event.actorId }}</dd></div>
                <div><dt>Entity type</dt><dd>{{ selectedEvent.event.entityType }}</dd></div>
                <div><dt>Entity id</dt><dd>{{ selectedEvent.event.entityId }}</dd></div>
              </dl>
            </details>
          </article>
        </div>

        <UAlert
          v-if="audit.loadMoreError.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="Older audit events could not be loaded"
          description="The events already shown are still available. Retry to continue searching."
        >
          <template #actions><UButton label="Retry older events" color="error" variant="soft" @click="audit.fetchNextPage()" /></template>
        </UAlert>
      </div>
</template>
