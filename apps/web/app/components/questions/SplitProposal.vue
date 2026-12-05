<script setup lang="ts">
import type { QuestionSplit } from '@kitman/core'

defineProps<{ readonly split: QuestionSplit }>()

const headingId = useId()
</script>

<template>
  <section class="kitman-split-proposal" :aria-labelledby="headingId">
    <h3 :id="headingId" class="kitman-split-proposal-heading">Split would move these acceptance criteria to new Tasks</h3>
    <ol class="kitman-split-proposal-entries">
      <li v-for="(entry, index) in split.entries" :key="index" class="kitman-split-proposal-entry" data-split-entry>
        <p class="kitman-split-proposal-entry-heading">New Task {{ index + 1 }} of {{ split.entries.length }}</p>
        <dl class="kitman-split-proposal-fields">
          <dt>Title</dt>
          <dd class="kitman-split-proposal-text" data-split-title>{{ entry.title }}</dd>
          <dt>Promise</dt>
          <dd class="kitman-split-proposal-text" data-split-promise>{{ entry.promise }}</dd>
          <dt>Criteria</dt>
          <dd>
            <ol class="kitman-split-proposal-criteria">
              <li v-for="(criterion, criterionIndex) in entry.criteria" :key="criterionIndex" data-split-criterion>
                <span class="kitman-split-proposal-number">{{ criterionIndex + 1 }} of {{ entry.criteria.length }}</span>
                <span class="kitman-split-proposal-text">{{ criterion }}</span>
              </li>
            </ol>
          </dd>
        </dl>
      </li>
    </ol>
  </section>
</template>
