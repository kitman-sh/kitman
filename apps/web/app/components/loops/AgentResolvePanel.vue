<script setup lang="ts">
import type {
  AgentResolveClassifier,
  AgentResolveFactEntry,
  AgentResolveResponse,
  AgentResolveRule,
  ChoiceRecordClassifierReason,
  ClassifierList,
  ProgramLoopList
} from '@kitman/core'
import { buildAgentRuleFactCatalogue, choiceSourceWords, factPredicateWords } from '@kitman/core/browser'
import type * as RuntimeType from '@kitman/core/runtime-type'
import { agentRuleErrorMessage } from '~/utils/agent-rules'
import { kitmanRequest } from '~/utils/browser-request'
import {
  catalogueFactNames,
  classifierTagOptionsMap,
  createPredicateKey,
  factDefinitionFor,
  isNumericFactType,
  parseFactRowValue
} from '~/utils/fact-predicates'

type FactRowDraft = {
  readonly key: string
  fact: string
  valueText: string
  selectedValues: string[]
}

type PickedTask = {
  readonly id: string
  readonly key: string
  readonly title: string
}

const props = defineProps<{
  workspaceId: string
  teamId: string
  agentId: string
  loops: readonly ProgramLoopList['items'][number][]
}>()

const apiBaseUrl = useKitmanApiBaseUrl()

const classifiersQuery = useQuery<ClassifierList>({
  queryKey: computed(() => ['kitman', 'classifiers', props.workspaceId, props.teamId]),
  enabled: useHydratedQueryEnabled(() => Boolean(props.workspaceId)),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'listClassifiers',
      createKitmanClient(apiBaseUrl).listClassifiers(
        props.workspaceId,
        props.teamId ? { teamId: props.teamId } : {}
      ),
      signal
    )
})

const classifiers = computed(() => classifiersQuery.data.value?.items ?? [])

const catalogue = computed(() => buildAgentRuleFactCatalogue(classifiers.value))

const factNames = computed(() => catalogueFactNames(catalogue.value))

const tagOptions = computed(() => classifierTagOptionsMap(classifiers.value))

const loop = ref('')

const role = ref('')

const taskSearch = ref('')

const selectedTask = shallowRef<PickedTask | undefined>(undefined)

const taskSearchQuery = useQuery({
  queryKey: computed(() => ['kitman', 'task-search-resolve', props.workspaceId, taskSearch.value.trim()]),
  enabled: useHydratedQueryEnabled(
    () => Boolean(props.workspaceId) && taskSearch.value.trim().length > 0 && selectedTask.value === undefined
  ),
  retry: false,
  queryFn: ({ signal }) =>
    kitmanRequest(
      'searchTeamTasks',
      createKitmanClient(apiBaseUrl).searchTeamTasks(props.workspaceId, taskSearch.value.trim()),
      signal
    )
})

const taskMatches = computed(() => taskSearchQuery.data.value?.items ?? [])

const chooseTask = (item: PickedTask) => {
  selectedTask.value = { id: item.id, key: item.key, title: item.title }
  taskSearch.value = ''
}

const clearTask = () => {
  selectedTask.value = undefined
  taskSearch.value = ''
}

const factRows = ref<FactRowDraft[]>([])

const closedValuesFor = (factName: string): readonly string[] | undefined => {
  const definition = factDefinitionFor(catalogue.value, factName)

  if (definition?.type === 'enum') return definition.values

  return tagOptions.value.get(factName)
}

const isSetFact = (factName: string): boolean => {
  const type = factDefinitionFor(catalogue.value, factName)?.type

  return type === 'string_set' || type === 'path_set'
}

const addFactRow = () => {
  const fact = factNames.value[0] ?? 'task.type'
  const closed = closedValuesFor(fact)

  factRows.value.push({
    key: createPredicateKey('fact'),
    fact,
    valueText: closed && !isSetFact(fact) ? (closed[0] ?? '') : '',
    selectedValues: []
  })
}

const removeFactRow = (index: number) => {
  factRows.value.splice(index, 1)
}

const onFactNameChange = (row: FactRowDraft, event: Event) => {
  if (!(event.target instanceof HTMLSelectElement)) return
  row.fact = event.target.value
  const closed = closedValuesFor(row.fact)

  row.selectedValues = []
  row.valueText = closed && !isSetFact(row.fact) ? (closed[0] ?? '') : ''
}

const toggleTagValue = (row: FactRowDraft, value: string, event: Event) => {
  const checked = event.target instanceof HTMLInputElement ? event.target.checked : false

  if (checked) {
    if (!row.selectedValues.includes(value)) row.selectedValues = [...row.selectedValues, value]
  } else {
    row.selectedValues = row.selectedValues.filter(item => item !== value)
  }
}

const running = ref(false)

const resolveError = ref('')

const result = shallowRef<AgentResolveResponse | undefined>(undefined)

let resolveSeq = 0

watch(
  () => [props.workspaceId, props.teamId, props.agentId],
  () => {
    resolveSeq += 1
    running.value = false
    result.value = undefined
    resolveError.value = ''
    selectedTask.value = undefined
    taskSearch.value = ''
    factRows.value = []
    loop.value = ''
    role.value = ''
  }
)

const onResolve = async () => {
  if (running.value) return
  resolveError.value = ''

  const factsPayload: Record<string, RuntimeType.JsonValue> = {}

  for (const row of factRows.value) {
    const definition = factDefinitionFor(catalogue.value, row.fact)

    if (definition === undefined) {
      resolveError.value =
        row.fact.startsWith('tag.') && classifiersQuery.isError.value
          ? `Classifiers failed to load, so "${row.fact}" cannot be validated right now. Retry loading Classifiers.`
          : `Unknown Fact "${row.fact}".`

      return
    }

    const parsed = parseFactRowValue(row.fact, definition, row.valueText, row.selectedValues)

    if (!parsed.ok) {
      resolveError.value = parsed.error

      return
    }

    factsPayload[row.fact] = parsed.value
  }

  running.value = true
  const requestSeq = ++resolveSeq
  const targetWorkspaceId = props.workspaceId
  const targetTeamId = props.teamId
  const targetAgentId = props.agentId

  const isSameRequest = () =>
    requestSeq === resolveSeq &&
    props.workspaceId === targetWorkspaceId &&
    props.teamId === targetTeamId &&
    props.agentId === targetAgentId

  try {
    const response = await kitmanRequest(
      'resolveAgent',
      createKitmanClient(apiBaseUrl).resolveAgent(targetWorkspaceId, {
        agent: targetAgentId,
        ...(targetTeamId ? { teamId: targetTeamId } : undefined),
        ...(loop.value.trim() ? { loop: loop.value.trim() } : undefined),
        ...(role.value.trim() ? { role: role.value.trim() } : undefined),
        ...(selectedTask.value ? { taskId: selectedTask.value.id } : undefined),
        ...(Object.keys(factsPayload).length > 0 ? { facts: factsPayload } : undefined)
      })
    )

    if (!isSameRequest()) return

    result.value = response
  } catch (error) {
    if (isSameRequest()) resolveError.value = agentRuleErrorMessage(error, 'Could not resolve Agent.')
  } finally {
    if (isSameRequest()) running.value = false
  }
}

const formatCandidateChoice = (candidate: AgentResolveResponse['candidates'][number]) =>
  [
    candidate.harness ?? 'default Harness',
    candidate.model ?? 'default model',
    ...(candidate.effort === undefined ? [] : [`${candidate.effort} effort`])
  ].join(' · ')

const formatRuleMatch = (rule: AgentResolveRule) => {
  const parts: string[] = []

  if (rule.match.agent !== undefined)
    parts.push(`agent=${Array.isArray(rule.match.agent) ? rule.match.agent.join(',') : rule.match.agent}`)

  if (rule.match.role !== undefined) parts.push(`role=${rule.match.role}`)

  if (rule.match.loop !== undefined) parts.push(`loop=${rule.match.loop}`)

  if (rule.match.facts !== undefined) parts.push(`when ${factPredicateWords(rule.match.facts)}`)

  return parts.length === 0 ? 'all agents' : parts.join(' ')
}

const formatClassifierReason = (reason: ChoiceRecordClassifierReason): string => {
  switch (reason.code) {
    case 'correction_matched':
      return `human correction matched${reason.tags?.length ? `: ${reason.tags.join(', ')}` : ''}`
    case 'correction_outdated':
      return `human correction outdated${reason.tags?.length ? `: ${reason.tags.join(', ')}` : ''}`
    case 'label_matched':
      return `human label matched${reason.labels?.length ? `: ${reason.labels.join(', ')}` : ''}`
    case 'conflicting_labels':
      return `human conflicting labels${reason.labels?.length ? `: ${reason.labels.join(', ')}` : ''}`
    case 'no_valid_labels':
      return reason.ignoredLabels?.length
        ? `human ignored labels: ${reason.ignoredLabels.join(', ')}`
        : 'human: no valid labels'
    case 'no_task':
      return 'human: no task'
    case 'entry_matched':
      return `static entry${reason.entryIndex === undefined ? '' : ` #${reason.entryIndex + 1}`} matched${reason.facts?.length ? ` from ${reason.facts.join(', ')}` : ''}`
    case 'no_match':
      return 'static: no match'
    default:
      return `${reason.stage}: ${reason.code}`
  }
}

const formatClassifierTags = (classifier: AgentResolveClassifier): string => {
  if (classifier.tags === 'unknown') return 'unknown'

  return classifier.tags.length === 0 ? '(none)' : classifier.tags.join(', ')
}

const formatFactValue = (entry: AgentResolveFactEntry): string => {
  if (entry.value.status === 'unknown') return 'unknown'

  if (entry.value.status === 'redacted') return `${entry.value.count} (paths hidden)`

  if (Array.isArray(entry.value.value)) return entry.value.value.length === 0 ? '(none)' : entry.value.value.join(', ')

  return String(entry.value.value)
}

const factSourceBadge = (entry: AgentResolveFactEntry) => {
  if (entry.value.status === 'redacted') return { label: 'redacted', color: 'warning' } as const

  if (entry.origin === 'given') return { label: 'given', color: 'primary' } as const

  if (entry.origin === 'task') return { label: 'task', color: 'info' } as const

  return { label: 'unknown', color: 'neutral' } as const
}

const inputTypeForFact = (factName: string): 'text' | 'number' => {
  const definition = factDefinitionFor(catalogue.value, factName)

  return definition && isNumericFactType(definition.type) ? 'number' : 'text'
}

const inputStepForFact = (factName: string): 1 | 'any' | undefined => {
  const definition = factDefinitionFor(catalogue.value, factName)

  if (!definition || !isNumericFactType(definition.type)) return undefined

  return definition.type === 'int' ? 1 : 'any'
}

const factPlaceholderFor = (factName: string): string => {
  const definition = factDefinitionFor(catalogue.value, factName)

  if (!definition) return 'Value'

  if (definition.type === 'path_set') return 'e.g. apps/web/app/foo.vue, packages/ui/bar.ts'

  if (definition.type === 'string_set') return 'e.g. frontend, urgency'

  if (definition.type === 'int') return 'e.g. 42'

  if (definition.type === 'number') return 'e.g. 1.5'

  return 'Value'
}
</script>

<template>
  <section class="kitman-record-section space-y-4" aria-labelledby="agent-resolve-heading">
    <div>
      <h2 id="agent-resolve-heading" class="text-base font-semibold text-highlighted">Try it</h2>
      <p class="mt-1 text-sm text-muted">
        Dry-run resolve {{ agentId }} against a Task and optional Facts without writing anything.
      </p>
    </div>

    <UAlert
      v-if="classifiersQuery.isError.value"
      color="error"
      variant="soft"
      icon="i-lucide-shield-alert"
      title="Classifiers failed to load"
      :description="`${classifiersQuery.error.value?.message ?? 'Could not load Classifiers.'} tag.* Facts are unavailable until Classifiers load.`"
      role="alert"
      :actions="[{ label: 'Retry', color: 'error', variant: 'soft', onClick: () => classifiersQuery.refetch() }]"
    />

    <form class="space-y-4 rounded-md border border-default p-4" novalidate @submit.prevent="onResolve">
      <div class="grid gap-3 sm:grid-cols-2">
        <UFormField label="Loop (optional)" description="Limits rules to a Loop.">
          <select
            v-model="loop"
            aria-label="Try it loop"
            class="w-full rounded-md border border-default bg-default px-2.5 py-1.5 text-sm text-default"
          >
            <option value="">Any Loop</option>
            <option v-for="item in loops" :key="item.id" :value="item.id">
              {{ item.title }} ({{ item.id }})
            </option>
          </select>
        </UFormField>

        <UFormField label="Role (optional)" description="Limits rules to a Loop role.">
          <UInput v-model="role" aria-label="Try it role" placeholder="e.g. reviewer" class="w-full" />
        </UFormField>
      </div>

      <div class="space-y-2">
        <label class="block text-sm font-medium text-highlighted" for="agent-resolve-task-search">Task (optional)</label>

        <div v-if="selectedTask" class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-default bg-elevated/40 px-3 py-2 text-sm">
          <span>
            <strong class="font-mono text-xs text-muted">{{ selectedTask.key }}</strong>
            <span class="ml-2">{{ selectedTask.title }}</span>
          </span>
          <UButton
            type="button"
            icon="i-lucide-x"
            label="Clear task"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="clearTask"
          />
        </div>

        <div v-else class="space-y-1.5">
          <UInput
            id="agent-resolve-task-search"
            v-model="taskSearch"
            aria-label="Task search"
            icon="i-lucide-search"
            placeholder="Search by Task key or title..."
            class="w-full"
          />
          <p v-if="taskSearchQuery.isPending.value && taskSearch.trim().length > 0" class="text-xs text-muted">
            Searching Tasks…
          </p>
          <p v-else-if="taskSearchQuery.isError.value" class="text-xs text-error" role="alert">
            Could not search Tasks: {{ taskSearchQuery.error.value?.message }}
          </p>
          <ul
            v-else-if="taskSearch.trim().length > 0 && taskMatches.length > 0"
            role="listbox"
            aria-label="Matching Tasks"
            class="divide-y divide-default rounded-md border border-default bg-default"
          >
            <li v-for="item in taskMatches" :key="item.id">
              <button
                type="button"
                class="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-elevated"
                @click="chooseTask(item)"
              >
                <span class="font-mono text-xs text-muted">{{ item.key }}</span>
                <span class="truncate">{{ item.title }}</span>
              </button>
            </li>
          </ul>
          <p v-else-if="taskSearch.trim().length > 0" class="text-xs text-muted">No matching Tasks.</p>
        </div>
      </div>

      <div class="space-y-2.5 border-t border-default pt-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <span class="text-sm font-medium text-highlighted">Facts</span>
          <UButton
            type="button"
            icon="i-lucide-plus"
            label="Add fact"
            size="xs"
            color="neutral"
            variant="outline"
            @click="addFactRow"
          />
        </div>

        <p v-if="factRows.length === 0" class="text-xs text-muted">
          No explicit Fact overrides. Facts from the selected Task are read automatically.
        </p>

        <div v-for="(row, index) in factRows" :key="row.key" class="flex flex-wrap items-center gap-2" :data-fact-row="index">
          <select
            :value="row.fact"
            :aria-label="`Fact ${index + 1} name`"
            class="min-w-44 rounded-md border border-default bg-default px-2 py-1.5 text-xs text-default"
            @change="onFactNameChange(row, $event)"
          >
            <option v-for="name in factNames" :key="name" :value="name">
              {{ name }}
            </option>
          </select>

          <template v-if="closedValuesFor(row.fact) && !isSetFact(row.fact)">
            <select
              v-model="row.valueText"
              :aria-label="`Fact ${index + 1} value`"
              class="min-w-40 flex-1 rounded-md border border-default bg-default px-2 py-1.5 text-xs text-default"
            >
              <option v-for="val in closedValuesFor(row.fact)" :key="val" :value="val">
                {{ val }}
              </option>
            </select>
          </template>

          <template v-else-if="closedValuesFor(row.fact) && isSetFact(row.fact)">
            <div class="flex min-w-40 flex-1 flex-wrap gap-1.5" role="group" :aria-label="`Fact ${index + 1} values`">
              <label
                v-for="val in closedValuesFor(row.fact)"
                :key="val"
                class="inline-flex cursor-pointer items-center gap-1 rounded border border-default bg-default px-2 py-1 text-xs text-default"
              >
                <input
                  type="checkbox"
                  :checked="row.selectedValues.includes(val)"
                  :aria-label="`Fact ${index + 1} value ${val}`"
                  class="rounded border-default"
                  @change="toggleTagValue(row, val, $event)"
                />
                {{ val }}
              </label>
            </div>
          </template>

          <template v-else>
            <UInput
              :model-value="row.valueText"
              :type="inputTypeForFact(row.fact)"
              :step="inputStepForFact(row.fact)"
              :aria-label="`Fact ${index + 1} value`"
              :placeholder="factPlaceholderFor(row.fact)"
              size="xs"
              class="min-w-44 flex-1"
              @update:model-value="row.valueText = String($event ?? '')"
            />
          </template>

          <UButton
            type="button"
            icon="i-lucide-x"
            :aria-label="`Remove fact ${index + 1}`"
            size="xs"
            color="neutral"
            variant="ghost"
            @click="removeFactRow(index)"
          />
        </div>
      </div>

      <UAlert
        v-if="resolveError"
        color="error"
        variant="soft"
        icon="i-lucide-triangle-alert"
        title="Dry-run resolve failed"
        :description="resolveError"
        role="alert"
      />

      <div class="flex justify-end">
        <UButton type="submit" icon="i-lucide-play" label="Try it" :loading="running" :disabled="running" />
      </div>
    </form>

    <div v-if="result" class="space-y-4 rounded-md border border-default p-4" aria-label="Resolve result">
      <div v-if="result.task" class="text-xs text-muted">
        Evaluated with Task <strong class="font-mono text-highlighted">{{ result.task.key }}</strong>
      </div>

      <section class="space-y-2" data-resolve-section="candidates">
        <h3 class="text-sm font-semibold text-highlighted">Resolved candidates</h3>
        <p v-if="result.candidates.length === 0" class="text-xs text-muted">No candidates resolved.</p>
        <ol v-else class="space-y-1.5 text-sm">
          <li
            v-for="(candidate, index) in result.candidates"
            :key="index"
            class="flex flex-wrap items-baseline justify-between gap-2 rounded border border-default bg-elevated/40 px-3 py-1.5"
          >
            <span><strong>{{ index + 1 }}.</strong> {{ formatCandidateChoice(candidate) }}</span>
            <span class="text-xs text-muted">{{ choiceSourceWords(candidate.source) }}</span>
          </li>
        </ol>
      </section>

      <section class="space-y-2" data-resolve-section="rules">
        <h3 class="text-sm font-semibold text-highlighted">Rules</h3>
        <p v-if="result.rules.length === 0" class="text-xs text-muted">No Agent Rules considered.</p>
        <ul v-else class="space-y-1.5 text-sm">
          <li
            v-for="rule in result.rules"
            :key="`${rule.ruleId}@${rule.revision}`"
            class="space-y-1 rounded border border-default px-3 py-2"
          >
            <div class="flex flex-wrap items-center gap-2">
              <strong class="text-xs font-semibold">{{ rule.ruleId }}@r{{ rule.revision }}</strong>
              <UBadge :color="rule.matched ? 'success' : 'neutral'" variant="subtle" size="xs">
                {{ rule.matched ? 'Matched' : 'Did not match' }}
              </UBadge>
              <UBadge v-if="rule.conditional" color="info" variant="subtle" size="xs">Conditional</UBadge>
              <UBadge color="neutral" variant="outline" size="xs">
                {{ rule.owner.teamId ? 'Team' : 'Workspace' }}
              </UBadge>
              <span v-if="rule.fields.length > 0" class="text-xs text-muted">
                set {{ rule.fields.join(', ') }}
              </span>
            </div>
            <p class="text-xs text-muted">{{ formatRuleMatch(rule) }}</p>
            <p v-if="rule.skippedSkills?.length" class="text-xs text-warning">
              Skipped missing skills: {{ rule.skippedSkills.join(', ') }}
            </p>
          </li>
        </ul>
      </section>

      <section class="space-y-2" data-resolve-section="classifiers">
        <h3 class="text-sm font-semibold text-highlighted">Classifiers</h3>
        <p v-if="result.classifiers.length === 0" class="text-xs text-muted">No Classifiers evaluated.</p>
        <ul v-else class="space-y-1.5 text-sm">
          <li
            v-for="classifier in result.classifiers"
            :key="`${classifier.classifierId}@${classifier.revision}`"
            class="space-y-1 rounded border border-default px-3 py-2"
          >
            <div class="flex flex-wrap items-center gap-2">
              <strong class="text-xs font-semibold">{{ classifier.name }}</strong>
              <span class="text-xs text-muted">r{{ classifier.revision }} · {{ classifier.cardinality }}</span>
              <UBadge color="neutral" variant="subtle" size="xs">
                {{ formatClassifierTags(classifier) }}
              </UBadge>
              <UBadge v-if="classifier.stage" color="info" variant="outline" size="xs">
                via {{ classifier.stage }}
              </UBadge>
            </div>
            <p v-if="classifier.reasons.length > 0" class="text-xs text-muted">
              {{ classifier.reasons.map(formatClassifierReason).join('; ') }}
            </p>
          </li>
        </ul>
      </section>

      <section class="space-y-2" data-resolve-section="facts">
        <h3 class="text-sm font-semibold text-highlighted">Facts</h3>
        <p v-if="result.facts.length === 0" class="text-xs text-muted">No Facts read.</p>
        <ul v-else class="divide-y divide-default rounded border border-default text-sm">
          <li
            v-for="entry in result.facts"
            :key="entry.name"
            class="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5"
            :data-fact-name="entry.name"
          >
            <span class="font-mono text-xs text-highlighted">{{ entry.name }}</span>
            <span class="flex items-center gap-2">
              <span class="text-xs text-muted">{{ formatFactValue(entry) }}</span>
              <UBadge :color="factSourceBadge(entry).color" variant="subtle" size="xs">
                {{ factSourceBadge(entry).label }}
              </UBadge>
            </span>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>
