<script setup lang="ts">
import type { FactCatalogue, FactOperator } from '@kitman/core'
import { FactOperators } from '@kitman/core/browser'
import {
  allowedValuesForFact,
  applyFactChangeToLeaf,
  applyOperatorChangeToLeaf,
  catalogueFactNames,
  emptyPredicateLeafDraft,
  factDefinitionFor,
  factOperatorLabel,
  isNumericFactType,
  operatorsForFact,
  type PredicateCombinator,
  type PredicateDraft,
  type PredicateGroupDraft,
  type PredicateLeafDraft
} from '~/utils/fact-predicates'

const props = withDefaults(
  defineProps<{
    catalogue: FactCatalogue
    tagOptions?: ReadonlyMap<string, readonly string[]> | undefined
    label?: string
    idPrefix?: string
    emptyText?: string
    addLabel?: string
    error?: string | undefined
  }>(),
  {
    tagOptions: undefined,
    label: 'When',
    idPrefix: 'predicate',
    emptyText: 'No conditions yet. Add a condition to match specific Facts.',
    addLabel: 'Add condition',
    error: undefined
  }
)

const model = defineModel<PredicateDraft>({ required: true })

const factNames = computed(() => catalogueFactNames(props.catalogue))

const addCondition = (target: PredicateLeafDraft[] | (PredicateLeafDraft | PredicateGroupDraft)[] = model.value.items) => {
  target.push(emptyPredicateLeafDraft(props.catalogue))
}

const removeItem = (items: (PredicateLeafDraft | PredicateGroupDraft)[], index: number) => {
  items.splice(index, 1)
}

const updateNestedGroup = (index: number, next: PredicateDraft) => {
  const target = model.value.items[index]

  if (target && target.kind === 'group') {
    target.combinator = next.combinator
    target.items = next.items
  }
}

const onCombinatorEvent = (event: Event, target: { combinator: PredicateCombinator }) => {
  if (event.target instanceof HTMLSelectElement) {
    target.combinator = event.target.value === 'any' ? 'any' : 'all'
  }
}

const onFactChange = (leaf: PredicateLeafDraft, event: Event) => {
  if (event.target instanceof HTMLSelectElement) {
    applyFactChangeToLeaf(leaf, event.target.value, props.catalogue, props.tagOptions)
  }
}

const onOperatorChange = (leaf: PredicateLeafDraft, event: Event) => {
  const target = event.target

  if (!(target instanceof HTMLSelectElement)) return
  const next = FactOperators.find(candidate => candidate === target.value)

  if (next) applyOperatorChangeToLeaf(leaf, next, props.catalogue, props.tagOptions)
}

const toggleSelectedValue = (leaf: PredicateLeafDraft, value: string, checked: boolean) => {
  if (checked) {
    if (!leaf.selectedValues.includes(value)) leaf.selectedValues = [...leaf.selectedValues, value]
  } else {
    leaf.selectedValues = leaf.selectedValues.filter(item => item !== value)
  }
}

const closedValuesFor = (leaf: PredicateLeafDraft): readonly string[] | undefined =>
  allowedValuesForFact(props.catalogue, leaf.fact, props.tagOptions)

const operatorOptionsFor = (factName: string): readonly { readonly label: string; readonly value: FactOperator }[] =>
  operatorsForFact(props.catalogue, factName).map(op => ({
    label: factOperatorLabel(op),
    value: op
  }))

const valuePlaceholderFor = (leaf: PredicateLeafDraft): string => {
  const definition = factDefinitionFor(props.catalogue, leaf.fact)

  if (leaf.operator === 'matchesAny') return 'e.g. apps/web/**, packages/ui/**'

  if (leaf.operator === 'hasAny') return 'e.g. frontend, accessibility'

  if (leaf.operator === 'in') {
    if (definition && isNumericFactType(definition.type)) return 'e.g. 1, 2, 3'

    return 'e.g. value-1, value-2'
  }

  if (definition && isNumericFactType(definition.type)) return definition.type === 'int' ? 'e.g. 100' : 'e.g. 1.5'

  if (definition?.type === 'path') return 'e.g. owner/repo'

  return 'Value'
}

const inputTypeFor = (leaf: PredicateLeafDraft): 'text' | 'number' => {
  const definition = factDefinitionFor(props.catalogue, leaf.fact)

  if (!definition || !isNumericFactType(definition.type)) return 'text'

  if (leaf.operator === 'in') return 'text'

  return 'number'
}

const inputStepFor = (leaf: PredicateLeafDraft): 1 | 'any' | undefined => {
  const definition = factDefinitionFor(props.catalogue, leaf.fact)

  if (!definition || !isNumericFactType(definition.type) || leaf.operator === 'in') return undefined

  return definition.type === 'int' ? 1 : 'any'
}

const isCheckboxChecked = (event: Event): boolean =>
  event.target instanceof HTMLInputElement ? event.target.checked : false
</script>

<template>
  <div class="space-y-2.5" :data-predicate-builder="idPrefix">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-xs font-medium text-highlighted">{{ label }}</span>
      <div class="flex flex-wrap items-center gap-2">
        <select
          v-if="model.items.length > 1"
          :value="model.combinator"
          :aria-label="`${label} combinator`"
          class="rounded-md border border-default bg-default px-2 py-1 text-xs text-default"
          @change="onCombinatorEvent($event, model)"
        >
          <option value="all">Match all (and)</option>
          <option value="any">Match any (or)</option>
        </select>
        <UButton
          type="button"
          icon="i-lucide-plus"
          :label="addLabel"
          size="xs"
          color="neutral"
          variant="outline"
          @click="addCondition()"
        />
      </div>
    </div>

    <p v-if="model.items.length === 0" class="text-xs text-muted">{{ emptyText }}</p>

    <div v-else class="space-y-2">
      <div
        v-for="(node, index) in model.items"
        :key="node.key"
        class="rounded-md border border-default bg-elevated/40 p-2.5"
        :data-predicate-row="index"
      >
        <div v-if="node.kind === 'leaf'" class="space-y-2">
          <div class="flex flex-wrap items-center gap-2">
            <label class="inline-flex items-center gap-1 text-xs text-muted">
              <input
                v-model="node.negated"
                type="checkbox"
                :aria-label="`${label} condition ${index + 1} negate`"
                class="rounded border-default"
              />
              not
            </label>

            <select
              :value="node.fact"
              :aria-label="`${label} condition ${index + 1} fact`"
              class="min-w-44 rounded-md border border-default bg-default px-2 py-1.5 text-xs text-default"
              @change="onFactChange(node, $event)"
            >
              <option v-for="factName in factNames" :key="factName" :value="factName">
                {{ factName }}
              </option>
            </select>

            <select
              :value="node.operator"
              :aria-label="`${label} condition ${index + 1} operator`"
              class="min-w-32 rounded-md border border-default bg-default px-2 py-1.5 text-xs text-default"
              @change="onOperatorChange(node, $event)"
            >
              <option v-for="option in operatorOptionsFor(node.fact)" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>

            <template v-if="node.operator === 'unknown'">
              <span class="text-xs text-muted">no value needed</span>
            </template>

            <template v-else-if="closedValuesFor(node) && (node.operator === 'is' || node.operator === 'has')">
              <select
                v-model="node.valueText"
                :aria-label="`${label} condition ${index + 1} value`"
                class="min-w-36 flex-1 rounded-md border border-default bg-default px-2 py-1.5 text-xs text-default"
              >
                <option value="" disabled>Select value</option>
                <option v-for="val in closedValuesFor(node)" :key="val" :value="val">
                  {{ val }}
                </option>
              </select>
            </template>

            <template v-else-if="closedValuesFor(node) && (node.operator === 'in' || node.operator === 'hasAny')">
              <div
                class="flex min-w-40 flex-1 flex-wrap gap-1.5"
                role="group"
                :aria-label="`${label} condition ${index + 1} values`"
              >
                <label
                  v-for="val in closedValuesFor(node)"
                  :key="val"
                  class="inline-flex cursor-pointer items-center gap-1 rounded border border-default bg-default px-2 py-1 text-xs text-default"
                >
                  <input
                    type="checkbox"
                    :checked="node.selectedValues.includes(val)"
                    :aria-label="`${label} condition ${index + 1} value ${val}`"
                    class="rounded border-default"
                    @change="toggleSelectedValue(node, val, isCheckboxChecked($event))"
                  />
                  {{ val }}
                </label>
              </div>
            </template>

            <template v-else>
              <UInput
                :model-value="node.valueText"
                :type="inputTypeFor(node)"
                :step="inputStepFor(node)"
                :aria-label="`${label} condition ${index + 1} value`"
                :placeholder="valuePlaceholderFor(node)"
                size="xs"
                class="min-w-40 flex-1"
                @update:model-value="node.valueText = String($event ?? '')"
              />
            </template>

            <UButton
              type="button"
              icon="i-lucide-x"
              :aria-label="`Remove ${label} condition ${index + 1}`"
              size="xs"
              color="neutral"
              variant="ghost"
              @click="removeItem(model.items, index)"
            />
          </div>
          <p v-if="node.operator === 'matchesAny'" class="text-[11px] text-muted">
            Comma-separated path globs (for example <code>apps/web/**, packages/ui/**</code>). Exact glob matching, no regular expressions.
          </p>
        </div>

        <div v-else class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <label class="inline-flex items-center gap-1 text-xs text-muted">
                <input
                  v-model="node.negated"
                  type="checkbox"
                  :aria-label="`${label} group ${index + 1} negate`"
                  class="rounded border-default"
                />
                not
              </label>
              <select
                :value="node.combinator"
                :aria-label="`${label} group ${index + 1} combinator`"
                class="rounded-md border border-default bg-default px-2 py-1 text-xs text-default"
                @change="onCombinatorEvent($event, node)"
              >
                <option value="all">Match all (and)</option>
                <option value="any">Match any (or)</option>
              </select>
            </div>
            <div class="flex items-center gap-1">
              <UButton
                type="button"
                icon="i-lucide-plus"
                label="Add condition"
                size="xs"
                color="neutral"
                variant="outline"
                @click="addCondition(node.items)"
              />
              <UButton
                type="button"
                icon="i-lucide-x"
                :aria-label="`Remove ${label} group ${index + 1}`"
                size="xs"
                color="neutral"
                variant="ghost"
                @click="removeItem(model.items, index)"
              />
            </div>
          </div>

          <FactPredicateBuilder
            :model-value="node"
            :catalogue="catalogue"
            :tag-options="tagOptions"
            :label="`${label} group ${index + 1}`"
            :id-prefix="`${idPrefix}-g${index}`"
            empty-text="Add a condition to this group."
            @update:model-value="updateNestedGroup(index, $event)"
          />
        </div>
      </div>
    </div>

    <p v-if="error" class="text-xs text-error" role="alert">{{ error }}</p>
  </div>
</template>
