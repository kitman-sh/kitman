<script setup lang="ts">
import { injectRegistry, useAtomValue } from '@effect/atom-vue'
import { readValue, readView } from '~/utils/kitman-atoms'
import { projectsAtom } from '~/utils/projects'

/** Settings → Releases: the branch a chosen Project's work merges into, as its own page sets it too. */
const props = defineProps<{ workspaceId: string }>()

const registry = injectRegistry()

const projects = useAtomValue(() => projectsAtom(props.workspaceId))

const reload = () => registry.refresh(projectsAtom(props.workspaceId))

const view = computed(() => readView(projects.value))

const items = computed(() =>
  (readValue(view.value)?.items ?? []).map(project => ({ label: project.name, value: project.id }))
)

const projectId = ref<string>()
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="target-branch-heading">
    <div class="kitman-settings-section-heading">
      <div>
        <h2 id="target-branch-heading">Where a Project's work merges</h2>
        <p>
          A Project can name a target branch, such as release/next, used in each repository its Tasks work in. A Run on
          one of its Tasks starts from that branch and its ChangeRequest targets it, unless the Run names its own branch
          or continues an open ChangeRequest. Kitman makes the branch from the repository's default branch when it is
          missing, and the Project's Release gates and tags it. Changing it moves no open ChangeRequest. A Milestone
          names its own on its Project's page, made from and delivering into the Project's, and a Task its own on its
          page, whatever its Milestone and Project say.
        </p>
      </div>
    </div>
    <div class="space-y-4">
      <p v-if="view.state === 'loading'" class="text-sm text-muted" role="status">Reading Projects…</p>
      <UAlert
        v-else-if="view.state === 'failed'"
        color="error"
        variant="soft"
        icon="i-lucide-circle-alert"
        title="The Projects could not be read"
        :description="view.message"
        :actions="[{ label: 'Try again', color: 'neutral', variant: 'outline', onClick: reload }]"
        role="alert"
      />
      <p v-else-if="items.length === 0" class="text-sm text-muted">No Projects yet.</p>
      <template v-else>
        <UFormField label="Project">
          <USelect v-model="projectId" :items="items" class="w-64" placeholder="Choose a Project" aria-label="Project" />
        </UFormField>
        <SettingsTargetBranchField
          v-if="projectId"
          :key="projectId"
          :scope="{ kind: 'project', workspaceId, projectId }"
          label="Target branch"
        />
      </template>
    </div>
  </section>
</template>
