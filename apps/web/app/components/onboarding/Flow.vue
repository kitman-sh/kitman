<script setup lang="ts">
import type { WorkspaceSetup } from '@kitman/core'
import { onboardingPath } from '~~/shared/types/auth-session'
import { appDefaultPath } from '~~/shared/types/route-contract'
import TaskCreateModal from '~/components/tasks/TaskCreateModal.vue'
import type { onboardingView, SetupStepId } from '~/utils/setup-steps'

const props = defineProps<{
  readonly setup: WorkspaceSetup
  readonly view: ReturnType<typeof onboardingView>
  readonly workspaceName: string
  readonly admin: boolean
}>()

const emit = defineEmits<{ changed: [] }>()

const workspaceId = useSelectedWorkspaceId()

const settingsMutations = useSettingsMutations({ workspaceId })

const current = computed(() => props.view.steps.find(step => step.id === props.view.step))

const explanations = computed<Record<SetupStepId, string>>(() => ({
  connect: 'Kitman reads your repositories and opens ChangeRequests there.',
  repositories:
    'Repositories you pick together become one Team. Their lint, typecheck and test tasks become the checks agents must pass.',
  machine: 'Agents run on Runners: your machine, a server or CI. This step is done once your machine checks in.',
  invite: `They join ${props.workspaceName} and see every Team. You can skip this.`,
  handOff:
    'Write what you want done and hand it to an agent. It works on your machine and opens a ChangeRequest for you to review.'
}))

const stepPath = (step: SetupStepId | undefined) => (step === undefined ? appDefaultPath : `${onboardingPath}?step=${step}`)

const go = (step: SetupStepId | undefined) => navigateTo(stepPath(step))

// Pin the open step first, so finishing it does not move the flow on before Continue.
async function stayAndRefresh() {
  await navigateTo(stepPath(props.view.step), { replace: true })
  emit('changed')
}

const machineJoining = ref(false)

/** A Runner checks in before its machine is ready, which would move the flow on and hide the rest. */
async function followMachine(joining: boolean) {
  machineJoining.value = joining

  if (joining) await navigateTo(stepPath('machine'), { replace: true })
}

const heading = useTemplateRef<HTMLHeadingElement>('heading')

watch(
  () => props.view.step,
  async () => {
    machineJoining.value = false
    await nextTick()
    heading.value?.focus()
  }
)

const inviteEmails = ref('')

const inviteError = ref('')

const inviting = ref(false)

const toast = useToast()

const emails = computed(() =>
  inviteEmails.value
    .split(/[\s,;]+/u)
    .map(email => email.trim())
    .filter(email => email !== '')
)

async function invite() {
  inviteError.value = ''

  if (emails.value.length === 0) {
    inviteError.value = 'Enter at least one email address.'

    return
  }

  inviting.value = true
  const failed: string[] = []

  for (const email of emails.value) {
    try {
      await settingsMutations.inviteMember.mutateAsync({ email, role: 'member' })
    } catch {
      failed.push(email)
    }
  }

  inviting.value = false
  const sent = emails.value.length - failed.length
  inviteEmails.value = failed.join(', ')

  if (failed.length > 0) inviteError.value = `Not sent to ${failed.join(', ')}. Check the addresses and try again.`

  if (sent > 0) {
    toast.add({ title: sent === 1 ? 'Invitation sent' : `${sent} invitations sent`, color: 'success', icon: 'i-lucide-check' })
    await stayAndRefresh()
  }
}

const newTaskOpen = ref(false)

watch(newTaskOpen, open => {
  if (!open) void stayAndRefresh()
})
</script>

<template>
  <div class="kitman-onboarding">
    <ol class="kitman-onboarding-steps" aria-label="Setup steps">
      <li v-for="(step, position) in view.steps" :key="step.id">
        <span
          class="kitman-onboarding-step-number"
          :data-state="step.done ? 'done' : step.id === view.step ? 'current' : 'todo'"
          aria-hidden="true"
        >
          <UIcon v-if="step.done" name="i-lucide-check" class="size-4" />
          <template v-else>{{ position + 1 }}</template>
        </span>
        <NuxtLink
          :to="stepPath(step.id)"
          :aria-current="step.id === view.step ? 'step' : undefined"
          class="kitman-onboarding-step"
        >
          {{ step.label }}
          <span v-if="step.done" class="kitman-onboarding-step-note">Done</span>
          <span v-else-if="step.skipped" class="kitman-onboarding-step-note">Skipped</span>
        </NuxtLink>
      </li>
    </ol>

    <section class="kitman-onboarding-panel" aria-labelledby="onboarding-step-heading">
      <header class="grid gap-1">
        <h2 id="onboarding-step-heading" ref="heading" tabindex="-1" class="kitman-onboarding-heading">
          {{ current?.label }}
        </h2>
        <p class="text-muted">{{ explanations[view.step] }}</p>
      </header>

      <CommonMainActionScope :taken="current?.done === true">
        <CommonMainActionGroup>
          <div class="kitman-onboarding-body">
            <template v-if="view.step === 'connect'">
              <UAlert
                v-if="setup.forgeConnected"
                color="success"
                variant="subtle"
                icon="i-lucide-circle-check"
                title="A forge is connected"
                role="status"
              />
              <p v-else-if="!admin" class="text-sm">Only an admin can connect a forge. Ask one, or skip this step.</p>
              <template v-else>
                <div v-if="setup.oneClickConnect.github || setup.oneClickConnect.gitlab" class="flex flex-wrap gap-2">
                  <ConnectGitlab v-if="setup.oneClickConnect.gitlab" label="Connect GitLab.com" />
                  <ConnectGithub v-if="setup.oneClickConnect.github" label="Connect GitHub" />
                </div>
                <details class="kitman-onboarding-more" :open="!setup.oneClickConnect.github && !setup.oneClickConnect.gitlab">
                  <summary>With an access token</summary>
                  <OnboardingForgeTokenConnect class="mt-3" @connected="stayAndRefresh" />
                </details>
              </template>
            </template>

            <template v-else-if="view.step === 'repositories'">
              <p v-if="!admin" class="text-sm">Only an admin can choose repositories. Ask one, or skip this step.</p>
              <ChooseRepositories v-else @bound="stayAndRefresh" />
            </template>

            <template v-else-if="view.step === 'machine'">
              <UAlert
                v-if="setup.machine.ready && !machineJoining"
                color="success"
                variant="subtle"
                icon="i-lucide-circle-check"
                title="Your machine is paired"
                :description="`It offers ${setup.machine.harnesses.join(', ') || 'no Harness yet'}.`"
                role="status"
              />
              <ul v-if="setup.machine.ready && !machineJoining && setup.machine.missing.length > 0" class="list-disc pl-5 text-sm text-muted">
                <li v-for="reason in setup.machine.missing" :key="reason">{{ reason }}</li>
              </ul>
              <PairMachine v-if="!setup.machine.ready || machineJoining" @update:joining="followMachine" />
              <details class="kitman-onboarding-more">
                <summary>A server or CI instead?</summary>
                <p class="mt-2 text-sm text-muted">
                  Shared Runners aren't signed in as a person and run every job in a sandbox.
                  <ULink to="/runners" class="text-link">Register a shared Runner</ULink>
                </p>
              </details>
            </template>

            <template v-else-if="view.step === 'invite'">
              <p v-if="!admin" class="text-sm">Only an admin can invite people. Ask one, or skip this step.</p>
              <form v-else class="grid gap-3" novalidate @submit.prevent="invite">
                <UFormField label="Emails" name="invite-emails" help="Separate addresses with commas or new lines." :error="inviteError || undefined">
                  <UTextarea v-model="inviteEmails" :rows="3" autoresize placeholder="e.g. ana@example.com, jonas@example.com" class="w-full" />
                </UFormField>
                <UButton type="submit" label="Send invites" :variant="current?.done ? 'soft' : 'solid'" class="justify-self-start" :loading="inviting" />
              </form>
            </template>

            <template v-else-if="view.step === 'handOff'">
              <UAlert
                v-if="setup.taskRun"
                color="success"
                variant="subtle"
                icon="i-lucide-circle-check"
                title="You have handed a Task to an agent"
                role="status"
              />
              <UButton
                label="Write your first Task"
                icon="i-lucide-bot"
                class="justify-self-start"
                :variant="setup.taskRun ? 'outline' : 'solid'"
                :color="setup.taskRun ? 'neutral' : 'primary'"
                @click="newTaskOpen = true"
              />
              <TaskCreateModal v-if="workspaceId" v-model:open="newTaskOpen" :workspace-id="workspaceId" with-hand-off />
            </template>
          </div>
        </CommonMainActionGroup>
      </CommonMainActionScope>

      <footer class="kitman-onboarding-footer">
        <UButton
          v-if="view.previous"
          label="Back"
          icon="i-lucide-arrow-left"
          color="neutral"
          variant="ghost"
          @click="go(view.previous)"
        />
        <UButton
          v-if="current?.done"
          :label="view.next ? 'Continue' : 'Finish setup'"
          trailing-icon="i-lucide-arrow-right"
          class="ms-auto"
          @click="go(view.next)"
        />
        <UButton
          v-else
          :label="view.next ? 'Skip' : 'Skip and finish'"
          color="neutral"
          variant="ghost"
          class="ms-auto"
          @click="go(view.next)"
        />
      </footer>
    </section>
  </div>
</template>

<style scoped>
.kitman-onboarding {
  display: grid;
  gap: 1.25rem;
}

.kitman-onboarding-steps {
  display: grid;
  gap: 0.5rem;
  margin: 0;
  padding: 0;
  list-style: none;
}

.kitman-onboarding-steps li {
  display: grid;
  grid-template-columns: 1.75rem minmax(0, 1fr);
  gap: 0.625rem;
  align-items: center;
}

.kitman-onboarding-step-number {
  display: grid;
  place-items: center;
  width: 1.75rem;
  height: 1.75rem;
  border-radius: 999px;
  background: var(--kitman-canvas);
  color: var(--ui-text-toned);
  font-family: var(--font-display);
  font-size: 0.8rem;
  font-weight: 700;
}

.kitman-onboarding-step-number[data-state='done'] {
  background: var(--mint);
  color: var(--ink);
}

.kitman-onboarding-step-number[data-state='current'] {
  background: var(--butter);
  color: var(--ink);
}

.kitman-onboarding-step {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
  min-height: 1.75rem;
  color: var(--ui-text-highlighted);
  font-weight: 500;
}

.kitman-onboarding-step[aria-current='step'] {
  font-weight: 700;
}

.kitman-onboarding-step-note {
  color: var(--ui-text-muted);
  font-size: 0.75rem;
  font-weight: 500;
}

.kitman-onboarding-panel {
  display: grid;
  gap: 1rem;
  min-width: 0;
  border-radius: var(--kitman-radius-paper);
  background: var(--kitman-canvas);
  padding: 1.5rem;
}

.kitman-onboarding-heading {
  font-size: var(--text-heading);
  font-weight: 800;
  color: var(--ui-text-highlighted);
}

.kitman-onboarding-heading:focus {
  outline: none;
}

.kitman-onboarding-heading:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: 2px;
}

.kitman-onboarding-body {
  display: grid;
  gap: 0.875rem;
  min-width: 0;
}

.kitman-onboarding-more summary {
  cursor: pointer;
  font-size: 0.875rem;
  font-weight: 600;
}

.kitman-onboarding-footer {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  border-top: 1px solid var(--kitman-border);
  padding-top: 1rem;
}
</style>
