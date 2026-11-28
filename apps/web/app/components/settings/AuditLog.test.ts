import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'

const audit = readFileSync(new URL('./AuditLog.vue', import.meta.url), 'utf8')

describe('Decision workspace layout contract', () => {
  test('keeps the Audit event title and facts on separate layout rails', () => {
    expect(audit).toContain('class="kitman-record-hero kitman-audit-record-hero"')
    expect(audit).toContain('class="kitman-audit-record-heading"')
  })
})
