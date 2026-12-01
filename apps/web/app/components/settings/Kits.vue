<script setup lang="ts">
import { useAtomValue } from '@effect/atom-vue'
import type { KitDrift } from '@kitman/core'
import { readValue, readView } from '~/utils/kitman-atoms'
import { installedKit, marketplaceAtom, marketplaceSettingsRows } from '~/utils/marketplace'
import { kitsAtom } from '~/utils/settings-atoms'

const props = defineProps<{ readonly workspaceId: string; readonly teamId?: string }>()

const read = useAtomValue(() => kitsAtom(props.workspaceId)(props.teamId ?? ''))

const kits = computed(() => readValue(readView(read.value)))

const marketplace = useAtomValue(() => marketplaceAtom(props.workspaceId)(props.teamId ?? ''))

const additions = computed(() =>
  marketplaceSettingsRows(readValue(readView(marketplace.value))?.items ?? [], props.teamId ? 'this Team' : 'this Workspace')
)

const { adding, addItem, controlItem, addFailure, controlFailure } = useKitControls(
  () => props.workspaceId,
  () => props.teamId ?? ''
)

const actorName = useActorName(() => props.workspaceId)

const driftValue = (drift: KitDrift, side: 'declared' | 'live') => JSON.stringify(drift[side]) ?? 'nothing'

const driftLine = (drift: KitDrift) =>
  `${drift.field} is ${driftValue(drift, 'live')}, deployed as ${driftValue(drift, 'declared')}${
    drift.changedBy ? ` · changed by ${actorName(drift.changedBy.actorId, drift.changedBy.actorType === 'human' ? 'human' : 'agent')}` : ''
  }`
</script>

<template>
  <div class="mt-4 grid gap-4">
    <article v-if="additions.length > 0" class="kitman-settings-list">
      <h3 class="text-sm font-semibold">From the Marketplace</h3>
      <ul aria-label="From the Marketplace">
        <li v-for="row in additions" :key="row.id" class="flex flex-wrap items-center gap-2 text-sm">
          <strong>{{ row.name }}</strong>
          <span class="text-muted">{{ row.kind }} · <code>{{ row.source }}</code></span>
          <MarketplaceAction
            :action="row.action"
            :adding="adding === row.id"
            :workspace-id="workspaceId"
            :kit="installedKit(row.item)"
            :item-name="row.name"
            @add="addItem(row.item)"
            @control="chosen => controlItem(row.item, chosen)"
          />
        </li>
      </ul>
      <UAlert
        v-if="addFailure || controlFailure"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        :title="addFailure ? 'Not added' : 'Not changed'"
        :description="addFailure || controlFailure"
        role="alert"
      />
    </article>
    <article v-for="kit in kits ?? []" :key="`${kit.layer}:${kit.name}`" class="kitman-settings-list">
      <header class="flex flex-wrap items-baseline gap-2">
        <strong class="font-mono">{{ kit.name }}</strong>
        <UBadge :label="kit.layer === 'workspace' ? 'Workspace layer' : 'Team layer'" color="neutral" variant="soft" />
      </header>
      <p class="text-sm text-muted">
        {{ kit.loops.length }} Loops · {{ kit.agents.length }} Agents · {{ kit.schedules.length }} Schedules
      </p>
      <h3 class="mt-2 text-sm font-semibold">Versions</h3>
      <ul :aria-label="`${kit.name} versions`">
        <li v-for="version in kit.versions" :key="version.number" class="text-sm">
          {{ version.number }} · {{ version.status }} · {{ version.provenance.commit?.slice(0, 12) ?? 'no commit'
          }}{{ version.provenance.clean ? '' : ' (dirty)' }} · by {{ actorName(version.deployedByActorId, version.deployedByActorType)
          }}{{ version.deployBindingId ? ' through a Deploy Binding' : '' }} · <CommonTimestamp :at="version.deployedAt" />
        </li>
      </ul>
      <template v-if="kit.schedules.length > 0">
        <h3 class="mt-2 text-sm font-semibold">Schedules</h3>
        <p class="text-xs text-muted">An edit in Kitman lasts until the Kit's next deploy resets it.</p>
        <ul :aria-label="`${kit.name} Schedules`">
          <li v-for="record in kit.schedules" :key="record.key" class="text-sm">
            <span class="font-mono">{{ record.key }}</span> · {{ record.name ?? record.id }}
            <ul v-if="kit.drift.some(drift => drift.kind === 'schedule' && drift.key === record.key)" class="ml-4" aria-label="Drift">
              <li
                v-for="drift in kit.drift.filter(entry => entry.kind === 'schedule' && entry.key === record.key)"
                :key="drift.field"
                class="text-warning"
              >
                Drift: {{ driftLine(drift) }}<template v-if="drift.changedBy && drift.changedAt"> <CommonTimestamp :at="drift.changedAt" /></template>
              </li>
            </ul>
          </li>
        </ul>
      </template>
    </article>
    <p v-if="kits?.length === 0" class="text-sm text-muted">
      No Kits deployed here yet. Deploy one with kitman deploy.
    </p>
  </div>
</template>
