<script setup lang="ts">
import * as RuntimeType from '@kitman/core/runtime-type'

import { hasRouteQueryChanges } from '~/utils/route-query'

definePageMeta({
  layout: 'dashboard',
})

useSeoMeta({
  title: 'Docs'
})

const guides = [{
  title: 'Getting Started',
  icon: 'i-lucide-rocket',
  audience: 'Users',
  path: '/knowledge/docs/getting-started',
  summary: 'Create your first Tasks, hand them to agents, and set up a repository with kitman init.',
  sections: [
    'A new Workspace has a first Team, so you can create a Task straight away.',
    'A Task needs a Team only when its work happens in a repository.',
    'kitman init logs you in, binds the Team and repository, starts your Runner and syncs your harness.',
    'Your Inbox tells you when a Run needs you.'
  ]
}, {
  title: 'Kitman CLI',
  icon: 'i-lucide-square-terminal',
  audience: 'Users',
  path: '/knowledge/docs/cli',
  summary: 'Pair a machine, repair a machine or checkout, and work with Kitman from a terminal.',
  sections: [
    'kitman init sets up a repository; run it again to repair what is missing.',
    'kitman docs search and kitman docs read search these guides offline.'
  ]
}, {
  title: 'Tasks',
  icon: 'i-lucide-panels-top-left',
  audience: 'Users',
  path: '/knowledge/docs/task-composition',
  summary: 'Teams, keys, Workflow States, Task Types, Labels, relations, sub-tasks, moving and starting Runs.',
  sections: [
    'Every Task belongs to one Team and keeps every key it has had.',
    'Each Team orders its own Workflow States and maps Run milestones to them.',
    'Task Types decide which Loop does a Task\'s kind of work.',
    'Tasks relate across Teams, nest as sub-tasks and move between Teams.'
  ]
}, {
  title: 'Scope a Task',
  icon: 'i-lucide-ruler',
  audience: 'Agents',
  path: '/knowledge/docs/scope-tasks',
  summary: 'How to scope a Task, so an agent can build it in one session and a review of it ends.',
  sections: [
    'One Promise per Task, with an open-ended one split into bounded Tasks.',
    'What a Task names: interfaces, cases, tests, where to start, out of scope and blockers.',
    'File Tasks reviews two or more related Tasks and files them with their blockers.'
  ]
}, {
  title: 'Handing Work to Agents',
  icon: 'i-lucide-bot',
  audience: 'Users',
  path: '/knowledge/docs/handing-work-to-agents',
  summary: 'Ready for agents, default Loops, the Research Loop and Start items in the Inbox.',
  sections: [
    'Moving a Task to Ready for agents starts its Task Type\'s default Loop.',
    'The Run and its ChangeRequest move the Task through its Team\'s workflow.',
    'Research attaches a cited report and posts its summary on the Task.',
    'A Run that cannot start asks its mover in the Inbox for what is missing.'
  ]
}, {
  title: 'Triage',
  icon: 'i-lucide-list-filter',
  audience: 'Users',
  path: '/knowledge/docs/triage',
  summary: 'Routing into Triage, the triage actions, triage duty and Triage Rules.',
  sections: [
    'Work from outside a Team lands in its Triage before its workflow.',
    'Accept, decline, mark duplicate, snooze or move each Task from the keyboard.',
    'Triage duty assigns new Triage Tasks round-robin.',
    'Triage Rules sort routine work without a person.'
  ]
}, {
  title: 'Inbox',
  icon: 'i-lucide-inbox',
  audience: 'Users',
  path: '/knowledge/docs/inbox',
  summary: 'What arrives in your Inbox, acting on it in place, and My Teams.',
  sections: [
    'Questions, failed Runs, reviews, Proposals, assignments and mentions arrive as items.',
    'Open an item to act on it without leaving the Inbox.',
    'Items that ask for an action clear themselves once it is taken.',
    'My Teams shows what is stuck and what is moving across your Teams.'
  ]
}, {
  title: 'Projects and Saved Views',
  icon: 'i-lucide-target',
  audience: 'Users',
  path: '/knowledge/docs/projects-and-views',
  summary: 'Cross-Team Projects with Milestones, filters, boards and Saved Views.',
  sections: [
    'Projects group Tasks from any Team into Milestones with derived progress.',
    'Filter, group and order any list of Tasks, as a list or a board.',
    'Save a view for yourself, your Team or the Workspace.'
  ]
}, {
  title: 'Kits',
  icon: 'i-lucide-package',
  audience: 'Users',
  path: '/knowledge/docs/kits',
  summary: 'Deploying, installing, publishing and syncing Kits.',
  sections: [
    'A Kit is a repository whose kitman.config.ts exports defineKit.',
    'Deploy a Kit with kitman deploy, or install one from npm with kitman kit add.',
    'A Team gets the Kits of its Owner chain, nearest first.'
  ]
}, {
  title: 'Loop Operations',
  icon: 'i-lucide-refresh-cw',
  audience: 'Agents',
  path: '/knowledge/docs/loop-operations',
  summary: 'Loop catalog, Run inspection, templates, promotion, and review-ready handoff.',
  sections: [
    'Direct Loops are proposed through reviewed changes before they mutate work.',
    'Git-backed Loops promote package changes through provider change requests and keep delivery artifacts linked.',
    'Runs expose step state, attempts, contracts, packages, capabilities, and safe output.',
    'Agents record evidence in Kitman and leave human-governed approvals explicit.'
  ]
}, {
  title: 'Runner Operations',
  icon: 'i-lucide-server-cog',
  audience: 'Operators',
  path: '/knowledge/docs/runner-operations',
  summary: 'Runner setup, health, leases, capability matching, sandbox policy, and recovery.',
  sections: [
    'Register runners with labels, supported harnesses, sandbox backends, and delivery tools.',
    'Use stale heartbeat, expired lease, incompatible capability, and sandbox diagnostics to explain missed Loop steps.',
    'Recover by restoring runner health, releasing expired leases, or updating Loop requirements.',
    'Do not expose secrets, raw logs, or source snapshots in browser state.',
    'Runs without a Team need a Runner that serves the whole Workspace.'
  ]
}]

const route = useRoute()

const router = useRouter()

const searchInput = ref(RuntimeType.isString(route.query.q) ? route.query.q : '')

const search = refDebounced(searchInput, 200)

const filteredGuides = computed(() => {
  const query = search.value.trim().toLocaleLowerCase()

  if (!query) return guides

  return guides.filter(guide => [guide.title, guide.audience, guide.summary, ...guide.sections]
    .some(value => value.toLocaleLowerCase().includes(query)))
})

const selectedGuidePath = ref(guidePathFromQuery(route.query.guide) ?? guides[0]?.path ?? '')

const selectedGuide = computed(() =>
  filteredGuides.value.find(guide => guide.path === selectedGuidePath.value) ?? filteredGuides.value[0]
)

watch([search, selectedGuidePath], async ([value, guidePath]) => {
  const firstPath = guides[0]?.path ?? ''

  const next = {
    ...(value.trim() ? { q: value.trim() } : undefined),
    ...(guidePath && guidePath !== firstPath ? { guide: guidePath.split('/').at(-1) } : undefined)
  }

  if (!hasRouteQueryChanges(route.query, next)) return
  await router.replace({
    path: '/knowledge/docs',
    query: next
  })
})

watch(() => route.query, query => {
  const querySearch = RuntimeType.isString(query.q) ? query.q : ''
  const queryGuidePath = guidePathFromQuery(query.guide) ?? guides[0]?.path ?? ''

  if (searchInput.value !== querySearch) searchInput.value = querySearch

  if (selectedGuidePath.value !== queryGuidePath) selectedGuidePath.value = queryGuidePath
})

watch(filteredGuides, (matches) => {
  if (matches.length > 0 && !matches.some(guide => guide.path === selectedGuidePath.value))
    selectedGuidePath.value = matches[0]?.path ?? ''
}, { immediate: true })

function guidePathFromQuery<ValueType>(value: ValueType) {
  if (!RuntimeType.isString(value)) return

  return guides.find(guide => guide.path.endsWith(`/${value}`))?.path
}
</script>

<template>
  <UDashboardPanel>
    <template #body>
      <div class="kitman-page kitman-control-page">
        <header class="kitman-page-heading">
          <div>
            <h1>Docs</h1>
          </div>
          <div class="kitman-page-actions">
            <UButton to="/knowledge" icon="i-lucide-arrow-left" label="Knowledge" color="neutral" variant="ghost" />
          </div>
        </header>
        <ShellSectionTabs />

        <section class="kitman-context-controls" aria-label="Guide search">
          <div class="kitman-toolbar-controls">
            <UInput
              v-model="searchInput"
              icon="i-lucide-search"
              name="guide-search"
              autocomplete="off"
              placeholder="Search guides…"
              aria-label="Search guides"
              class="w-full sm:w-96"
            />
            <span class="text-sm text-muted">
              {{ filteredGuides.length }} guide{{ filteredGuides.length === 1 ? '' : 's' }}
            </span>
          </div>
        </section>

        <div v-if="selectedGuide" class="kitman-docs-workspace">
          <aside class="kitman-docs-list" aria-label="Guide results">
            <p class="px-4 pt-4 text-xs font-semibold tracking-[0.08em] text-muted">Guides</p>
            <div class="kitman-docs-list-items">
              <button
                v-for="guide in filteredGuides"
                :key="guide.path"
                type="button"
                class="kitman-docs-list-item"
                :class="{ 'is-active': selectedGuide.path === guide.path }"
                :aria-current="selectedGuide.path === guide.path ? 'page' : undefined"
                @click="selectedGuidePath = guide.path"
              >
                <span class="flex items-start gap-3">
                  <UAvatar :icon="guide.icon" size="xs" />
                  <span class="min-w-0">
                    <span class="block text-sm font-medium text-highlighted">{{ guide.title }}</span>
                    <span class="mt-1 block text-xs leading-5 text-muted">{{ guide.audience }} · {{ guide.summary }}</span>
                  </span>
                </span>
              </button>
            </div>
          </aside>

          <article class="kitman-docs-detail">
          <div class="flex flex-wrap items-start justify-between gap-4">
            <div>
              <UBadge color="neutral" variant="subtle" :label="selectedGuide.audience" />
              <h2 class="mt-3 text-2xl font-semibold tracking-[-0.025em] text-highlighted">{{ selectedGuide.title }}</h2>
              <p class="mt-2 max-w-2xl text-sm leading-6 text-muted">{{ selectedGuide.summary }}</p>
            </div>
            <UButton :to="selectedGuide.path" icon="i-lucide-arrow-up-right" label="Open Guide" color="neutral" variant="soft" />
          </div>

          <section class="mt-8 border-t border-muted pt-6" aria-labelledby="guide-highlights-heading">
            <h3 id="guide-highlights-heading" class="text-sm font-semibold text-highlighted">What this guide covers</h3>
            <ul class="mt-4 divide-y divide-muted border-y border-muted">
              <li v-for="section in selectedGuide.sections" :key="section" class="flex gap-3 py-4 text-sm leading-6 text-muted">
                <UIcon name="i-lucide-check" class="mt-0.5 size-4 shrink-0 text-success" aria-hidden="true" />
                <span>{{ section }}</span>
              </li>
            </ul>
          </section>

          <section class="mt-8 border-t border-muted pt-6" aria-labelledby="troubleshooting-heading">
            <h3 id="troubleshooting-heading" class="text-sm font-semibold text-highlighted">Troubleshooting map</h3>
            <p class="mt-1 text-sm text-muted">Start from the visible symptom, then inspect the durable primitive that owns the evidence.</p>
            <dl class="mt-4 divide-y divide-muted border-y border-muted">
              <div class="py-4"><dt class="font-medium text-highlighted">A Task did not start a Run</dt><dd class="mt-1 text-sm leading-6 text-muted">Check the Start item in your Inbox: it names what is missing, such as the Task Type's default Loop or a repository.</dd></div>
              <div class="py-4"><dt class="font-medium text-highlighted">A Step is not picked up</dt><dd class="mt-1 text-sm leading-6 text-muted">Check runner heartbeat, lease state, sandbox backend, and required capabilities against the Run step diagnostics.</dd></div>
              <div class="py-4"><dt class="font-medium text-highlighted">Template promotion is blocked</dt><dd class="mt-1 text-sm leading-6 text-muted">Review proposal risk, package summary, capabilities, and approval policy before applying direct or Git-backed Loop changes.</dd></div>
            </dl>
          </section>
          </article>
        </div>

        <UAlert v-else color="neutral" variant="soft" icon="i-lucide-search-x" title="No guides match" description="Try a broader search, or clear the guide search to see the full library." />
      </div>
    </template>
  </UDashboardPanel>
</template>
