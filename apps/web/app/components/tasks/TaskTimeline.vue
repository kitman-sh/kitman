<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import type { TaskThreadEntry } from '@kitman/core'
import type { TeamTask } from '@kitman-sh/sdk/effect'
import { readValue, readView } from '~/utils/kitman-atoms'
import { repositoriesAtom, taskTimelineAtom } from '~/utils/task-atoms'
import { projectsAtom } from '~/utils/projects'
import { labelsAtom } from '~/utils/labels'
import { subTasksAtom, taskRelationsAtom } from '~/utils/task-relations'
import { taskTypesAtom } from '~/utils/task-types'
import { showMentions } from '~/utils/mentions'
import { causeActor, describeCause, describeChange, runLink, timeline } from '~/utils/task-view'
import { teamAtom } from '~/utils/team-atoms'
import TaskComposer from './TaskComposer.vue'
import TaskReactions from './TaskReactions.vue'

const props = defineProps<{ workspaceId: string; task: TeamTask }>()

const entries = useAtomValue(() => taskTimelineAtom(props.workspaceId)(props.task.id))

const view = computed(() => readView(entries.value))

const registry = injectRegistry()

const reload = () => registry.refresh(taskTimelineAtom(props.workspaceId)(props.task.id))

const team = useAtomValue(() => teamAtom(props.workspaceId)(props.task.team.id))

const repositories = useAtomValue(() => repositoriesAtom(props.workspaceId))

const labels = useAtomValue(() => labelsAtom(props.workspaceId))

const projects = useAtomValue(() => projectsAtom(props.workspaceId))

const types = useAtomValue(() => taskTypesAtom(props.workspaceId))

const relations = useAtomValue(() => taskRelationsAtom(props.workspaceId)(props.task.id))

const subTasks = useAtomValue(() => subTasksAtom(props.workspaceId)(props.task.id))

/** The keys of the Tasks this one names now: its parent, Relations and sub-tasks. */
const knownKeys = computed(() => {
  const named = readValue(readView(relations.value))

  return new Map(
    [
      ...(named?.parent === undefined ? [] : [named.parent]),
      ...(named?.items.map(item => item.task) ?? []),
      ...(readValue(readView(subTasks.value))?.items ?? [])
    ].map(task => [task.id, task.key])
  )
})

const projectItems = computed(() => readValue(readView(projects.value))?.items ?? [])

const detail = computed(() => readValue(readView(team.value)))

const people = computed(() => [...(detail.value?.members ?? []), ...(detail.value?.nonMembers ?? [])])

const personName = (id: string) => people.value.find(person => person.id === id)?.name

const names = {
  state: (id: string) => detail.value?.states.find(state => state.id === id)?.name ?? 'another state',
  person: (id: string) => personName(id) ?? 'someone',
  repository: (id: string) =>
    readValue(readView(repositories.value))?.items.find(repository => repository.id === id)?.name ?? 'a repository',
  label: (id: string) => readValue(readView(labels.value))?.items.find(label => label.id === id)?.name ?? 'a deleted Label',
  project: (id: string) => projectItems.value.find(item => item.id === id)?.name ?? 'a deleted Project',
  milestone: (id: string) =>
    projectItems.value.flatMap(item => item.milestones).find(milestone => milestone.id === id)?.name ??
    'a deleted Milestone',
  type: (id: string) =>
    readValue(readView(types.value))?.items.find(type => type.id === id)?.name ?? 'a removed Type',
  task: (id: string) => knownKeys.value.get(id)
}

const actorName = (actor: { readonly type: string; readonly id: string }) => {
  if (actor.type === 'human') return personName(actor.id) ?? 'Someone'

  if (actor.type === 'agent') return actor.id.startsWith('run:') ? 'A Run' : 'An agent'

  return 'Kitman'
}

const items = computed(() => {
  const value = readValue(view.value)

  return value === undefined ? [] : timeline(value.history.items, value.thread.items)
})

const me = useSignedInPersonId(toRef(props, 'workspaceId'))

const nameOf = (actorId: string) => personName(actorId) ?? 'Someone'

const entryAuthor = (entry: TaskThreadEntry) => actorName({ type: entry.actorType, id: entry.actorId })

const replying = ref<string>()

const replyBoxes = useTemplateRef<readonly { readonly focus: () => void }[]>('replyBox')

const reply = (entryId: string) => {
  replying.value = entryId
  void nextTick(() => replyBoxes.value?.[0]?.focus())
}
</script>

<template>
  <section aria-labelledby="task-activity" class="kitman-task-sect">
    <h2 id="task-activity">Activity</h2>
    <div v-if="view.state === 'loading'" class="space-y-2" aria-busy="true" aria-label="Loading activity">
      <USkeleton v-for="index in 3" :key="index" class="h-6" />
    </div>
    <UAlert
      v-else-if="view.state === 'failed' || view.state === 'stale'"
      :color="view.state === 'failed' ? 'error' : 'warning'"
      variant="soft"
      icon="i-lucide-circle-alert"
      :title="view.state === 'failed' ? 'Activity could not be read' : 'Showing activity as last read'"
      :description="view.message"
      :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
    />
    <ol v-if="items.length > 0" class="kitman-task-thread">
      <li v-for="item in items" :key="`${item.kind}-${item.entry.id}`" :class="item.kind === 'change' ? 'kitman-tev-sys' : 'kitman-tev'">
        <template v-if="item.kind === 'change'">
          <span class="kitman-tev-icon" aria-hidden="true"><UIcon name="i-lucide-circle-dot" class="size-3.5" /></span>
          <p>
            <span class="font-medium text-default">{{ causeActor(item.entry.cause) ?? actorName(item.entry.actor) }}</span>
            {{ describeChange(item.entry.change, names)
            }}<template v-if="describeCause(item.entry.cause)">, {{ describeCause(item.entry.cause) }}</template>
            · <CommonTimestamp :at="item.at" />
          </p>
        </template>
        <template v-else>
          <UAvatar :alt="entryAuthor(item.entry)" size="sm" aria-hidden="true" />
          <article class="kitman-comment" :aria-label="`${entryAuthor(item.entry)} wrote`">
            <header class="kitman-comment-head">
              <strong>{{ entryAuthor(item.entry) }}</strong>
              <CommonTimestamp :at="item.at" class="text-xs text-dimmed" />
            </header>
            <div class="kitman-comment-body">
              <p class="whitespace-pre-wrap">{{ showMentions(item.entry.content) }}</p>
              <NuxtLink
                v-if="runLink(item.entry.metadata)"
                :to="runLink(item.entry.metadata)?.to"
                class="text-sm text-primary hover:underline"
              >
                {{ runLink(item.entry.metadata)?.label }}
              </NuxtLink>
            </div>
            <TaskReactions :workspace-id="workspaceId" :entry="item.entry" :me="me" :name-of="nameOf" />
            <div v-if="item.replies.length > 0 || replying === item.entry.id" class="kitman-replies">
              <ol v-if="item.replies.length > 0" :aria-label="`Replies to ${entryAuthor(item.entry)}`">
                <li v-for="answer in item.replies" :key="answer.id" class="kitman-reply">
                  <UAvatar :alt="entryAuthor(answer)" size="2xs" aria-hidden="true" />
                  <div class="min-w-0">
                    <p class="text-sm">
                      <strong>{{ entryAuthor(answer) }}</strong>
                      <CommonTimestamp :at="answer.createdAt" class="ms-2 text-xs text-dimmed" />
                    </p>
                    <p class="whitespace-pre-wrap">{{ showMentions(answer.content) }}</p>
                    <TaskReactions :workspace-id="workspaceId" :entry="answer" :me="me" :name-of="nameOf" />
                  </div>
                </li>
              </ol>
              <TaskComposer
                v-if="replying === item.entry.id"
                ref="replyBox"
                :task-id="task.id"
                :people="people"
                :reply-to="item.entry.id"
                :label="`Reply to ${entryAuthor(item.entry)}`"
                placeholder="Reply in thread…"
                submit-label="Reply"
              >
                <UButton size="sm" color="neutral" variant="ghost" label="Close" @click="replying = undefined" />
              </TaskComposer>
            </div>
            <UButton
              v-if="replying !== item.entry.id"
              size="xs"
              color="primary"
              variant="link"
              class="kitman-comment-reply"
              :label="item.replies.length > 0 ? 'Reply in thread' : 'Reply'"
              @click="reply(item.entry.id)"
            />
          </article>
        </template>
      </li>
    </ol>
    <TaskComposer
      :task-id="task.id"
      :people="people"
      label="Comment"
      placeholder="Leave a comment… Type @ to mention someone"
      submit-label="Comment"
    />
  </section>
</template>
