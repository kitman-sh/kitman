<script setup lang="ts">
import type { DeployFileChange, DeployFilesQuestion } from '@kitman/core'
import DeployFileLink from '~/components/releases/DeployFileLink.vue'

/** What approving a deploy's files is about: where it deploys, from which tag's script, and each file that changed. */
const props = defineProps<{ readonly deploy: DeployFilesQuestion }>()

const headingId = useId()

const isFirst = computed(() => props.deploy.approvedTag === undefined)

const unreadReason = ({ asked }: DeployFileChange) => (asked?.status === 'unread' ? asked.reason : undefined)

const someUnread = computed(() => props.deploy.files.some(file => unreadReason(file) !== undefined))

/** What became of a file that is in only one of the two versions. */
const change = ({ approved, asked }: DeployFileChange) => {
  if (asked === undefined) return 'No longer a deploy file'

  return !isFirst.value && approved === undefined ? 'Not a deploy file before' : undefined
}
</script>

<template>
  <section class="grid min-w-0 gap-3 text-sm" :aria-labelledby="headingId" data-deploy-approval>
    <h3 :id="headingId" class="font-semibold text-highlighted [overflow-wrap:anywhere]">
      {{ isFirst ? `Approve the first deploy to ${deploy.target}?` : `Approve the changed deploy files of ${deploy.target}?` }}
    </h3>
    <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1">
      <dt class="text-muted">Target</dt>
      <dd class="font-mono [overflow-wrap:anywhere]" data-deploy-target>{{ deploy.target }}</dd>
      <dt class="text-muted">Tag</dt>
      <dd class="font-mono [overflow-wrap:anywhere]" data-deploy-tag>{{ deploy.tag }}</dd>
      <dt class="text-muted">Script tag</dt>
      <dd class="[overflow-wrap:anywhere]" data-deploy-script-tag>
        <span class="font-mono">{{ deploy.scriptTag }}</span>
        <template v-if="deploy.scriptTag !== deploy.tag">, a newer tag a person chose to supply the deploy script</template>
      </dd>
    </dl>
    <p v-if="isFirst" data-deploy-why>
      No one has approved how {{ deploy.target }} deploys yet. These files, at {{ deploy.scriptTag }}, decide what its deploy runs.
    </p>
    <p v-else data-deploy-why>
      These files are not as a person last approved them, at {{ deploy.approvedTag }}. They decide what the deploy runs.
    </p>
    <ul class="grid gap-2" aria-label="Deploy files to approve">
      <li v-for="file in deploy.files" :key="file.path" class="grid min-w-0 gap-1 rounded-md border border-default bg-default px-3 py-2" data-deploy-file>
        <div class="flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-1">
          <span class="min-w-0 flex-1 basis-48 font-mono [overflow-wrap:anywhere]">{{ file.path }}</span>
          <DeployFileLink v-if="file.approved" :path="file.path" :version="file.approved" prefix="Approved" />
          <DeployFileLink
            v-if="file.asked && file.asked.status !== 'unread'"
            :path="file.path"
            :version="file.asked"
            :prefix="isFirst ? 'To approve' : 'Now'"
          />
        </div>
        <p v-if="change(file)" class="text-xs text-muted">{{ change(file) }}</p>
        <p v-if="unreadReason(file) !== undefined" class="text-xs text-warning [overflow-wrap:anywhere]" data-deploy-file-unread>
          Kitman could not read it: {{ unreadReason(file) }}
        </p>
      </li>
    </ul>
    <p v-if="someUnread" class="text-warning" data-deploy-unread>
      Kitman cannot tell whether a file it could not read changed. Check it yourself at {{ deploy.scriptTag }}. Approving covers
      this deploy alone, and the next one asks again.
    </p>
    <p v-if="!deploy.adminsReadIt" class="text-muted" data-deploy-unseen>
      No owner or admin of the Workspace can see this Run. A member of its private Team or Mission can add one to answer.
    </p>
  </section>
</template>
