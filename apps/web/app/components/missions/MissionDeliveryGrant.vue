<script setup lang="ts">
import { missionCopy } from '~~/shared/types/mission-copy'
import { useAtomValue } from '@effect/atom-vue'
import type { ProjectDetail } from '@kitman-sh/sdk/effect'
import { formatKitmanDate } from '~~/shared/types/date-format'
import { isWorkspaceAdmin } from '~~/shared/types/settings'
import { readValue, readView } from '~/utils/kitman-atoms'
import { deliveryCeilingLabel, missionDeliveryGrantAtom, revokeMissionDeliveryGrantAtom } from '~/utils/missions'
import MissionDeliveryGrantActs from './MissionDeliveryGrantActs.vue'
import MissionDeliveryGrantEditor from './MissionDeliveryGrantEditor.vue'

const props = defineProps<{
  workspaceId: string
  projectId: string
  leadId?: string | undefined
  repositories: readonly Pick<ProjectDetail['repositories'][number], 'repoBindingId' | 'repository'>[]
}>()

const grantAtom = () => missionDeliveryGrantAtom(props.workspaceId)(props.projectId)

const read = useAtomValue(grantAtom)

const reload = useReadInTurn(grantAtom)

const view = computed(() => readView(read.value))

const grant = computed(() => readValue(view.value))

const now = useNow({ interval: 60_000 })

const active = computed(() => {
  const shown = grant.value

  return shown?.active === true && (shown.expiresAt === undefined || new Date(shown.expiresAt) > now.value)
    ? shown
    : undefined
})

const people = useWorkspacePeople(() => props.workspaceId)

const nameOf = (userId: string) => people.value.find(person => person.id === userId)?.name ?? 'Someone'

const authSession = useAuthSessionQuery(computed(() => props.workspaceId))

// The server also refuses anyone else; an admin must see the Mission, which showing this page already means.
const canChange = computed(() => {
  const me = authSession.data.value

  return me?.actorType === 'human' && (me.userId === props.leadId || isWorkspaceAdmin(me))
})

const editing = ref(false)

const editButton = useTemplateRef<HTMLElement>('editButton')

const revoke = useAtomAction(revokeMissionDeliveryGrantAtom)

const edit = () => {
  revoke.failure.value = ''
  editing.value = true
}

const closeEditor = () => {
  editing.value = false

  return nextTick(() => editButton.value?.querySelector('button')?.focus())
}

const end = () => revoke.run({ workspaceId: props.workspaceId, projectId: props.projectId })
</script>

<template>
  <div class="space-y-4">
    <section class="space-y-2" aria-labelledby="mission-delivery-grant">
      <h3 id="mission-delivery-grant" class="kitman-section-title">Delivery grant</h3>
      <div v-if="view.state === 'loading'" aria-busy="true" aria-label="Loading the delivery grant">
        <USkeleton class="h-6 w-64 max-w-full" />
      </div>
      <UAlert
        v-if="view.state === 'failed' || view.state === 'stale'"
        :color="view.state === 'failed' ? 'error' : 'warning'"
        variant="soft"
        icon="i-lucide-circle-alert"
        :title="view.state === 'failed' ? 'The delivery grant could not be read' : 'Showing the delivery grant as last read'"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
        role="alert"
      />
      <template v-if="grant">
        <dl v-if="active" class="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[max-content_1fr]" data-delivery-grant>
          <dt class="text-muted">The PM may</dt>
          <dd>{{ deliveryCeilingLabel(active.ceiling) }}</dd>
          <template v-if="active.ceiling === 'deploy'">
            <dt class="text-muted">Deploy Targets</dt>
            <dd class="flex flex-wrap gap-1">
              <UBadge
                v-for="target in active.deployTargets"
                :key="target"
                color="neutral"
                variant="soft"
                class="max-w-full [overflow-wrap:anywhere]"
                :label="target"
              />
            </dd>
          </template>
          <dt class="text-muted">Allowed by</dt>
          <dd>{{ nameOf(active.grantedBy) }}</dd>
          <template v-if="active.expiresAt">
            <dt class="text-muted">Ends</dt>
            <dd>{{ formatKitmanDate(active.expiresAt, 'date') }}</dd>
          </template>
        </dl>
        <p v-else class="text-sm" data-delivery-grant>Off — PM asks before merging, tagging, or deploying</p>

        <MissionDeliveryGrantEditor
          v-if="canChange && editing"
          :workspace-id="workspaceId"
          :project-id="projectId"
          :grant="active"
          :repositories="repositories"
          @saved="closeEditor"
          @cancel="closeEditor"
        />
        <div v-else-if="canChange" class="flex flex-wrap items-center gap-2">
          <span ref="editButton" class="inline-flex">
            <UButton
              size="sm"
              color="neutral"
              variant="outline"
              :label="active ? 'Change grant' : 'Give grant'"
              :disabled="revoke.pending.value"
              :title="revoke.pending.value ? 'Wait until the grant is ended' : undefined"
              @click="edit"
            />
          </span>
          <CommonConfirmAction
            v-if="active"
            size="sm"
            label="End grant"
            :confirm-label="`End the grant, so this ${missionCopy.noun}'s PM asks first`"
            :loading="revoke.pending.value"
            @confirm="end"
          />
        </div>
        <UAlert
          v-if="revoke.failure.value"
          color="error"
          variant="soft"
          icon="i-lucide-circle-alert"
          title="The grant was not ended"
          :description="revoke.failure.value"
          role="alert"
        />
      </template>
    </section>

    <MissionDeliveryGrantActs :workspace-id="workspaceId" :project-id="projectId" :name-of="nameOf" />
  </div>
</template>
