import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const source = readFileSync(new URL('./TriageRuleEditor.vue', import.meta.url), 'utf8')

describe('the Triage rule editor', () => {
  test('names no Team in its placeholders', () => {
    expect(source).not.toMatch(/placeholder="[^"]*\bto [A-Z]{2,}\b/)
  })

  test('heads the rule preview "Preview", so it reads as one rather than as a field', () => {
    expect(source).toMatch(
      /<section class="kitman-rule-preview" aria-labelledby="triage-rule-preview">\s*<h3 id="triage-rule-preview"[^>]*>Preview<\/h3>/
    )
  })
})
