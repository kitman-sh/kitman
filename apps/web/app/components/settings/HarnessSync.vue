<script setup lang="ts">
const commands = [
  { title: 'Set up every Harness', hint: 'Each one found on this machine.', command: 'kitman sync' },
  { title: 'Set up one Harness', hint: 'claude, codex, opencode, pi or antigravity.', command: 'kitman sync --harness codex' }
]

const { copy, copied, text } = useClipboard()

const isCopied = (command: string) => copied.value && text.value === command
</script>

<template>
  <section class="kitman-settings-section" aria-labelledby="settings-heading">
    <p class="kitman-settings-intro">
      <code>kitman sync</code> sets up each Harness on your machine with your Kits: this Workspace's, your Teams' and your
      own. Secrets are never written; each Harness reads them from your environment or its own login.
    </p>
    <dl class="kitman-settings-commands kitman-settings-rows-detail">
      <div v-for="row in commands" :key="row.command">
        <dt><strong>{{ row.title }}</strong><span>{{ row.hint }}</span></dt>
        <dd class="kitman-settings-command">
          <pre><code>{{ row.command }}</code></pre>
          <UButton
            :icon="isCopied(row.command) ? 'i-lucide-check' : 'i-lucide-copy'"
            label="Copy"
            :aria-label="`Copy ${row.command}`"
            color="neutral"
            variant="outline"
            @click="copy(row.command)"
          />
        </dd>
      </div>
    </dl>
    <span role="status" class="sr-only">{{ copied ? `Copied ${text}` : '' }}</span>
  </section>
</template>
