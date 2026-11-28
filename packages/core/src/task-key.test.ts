import { describe, expect, test } from 'vitest'
import {
  DefaultEpicBranchTemplate,
  DefaultIsolatedChildBranchTemplate,
  DefaultStandardBranchTemplate,
  validateBranchTemplate
} from './task-key'

describe('TaskKey branch conventions', () => {
  test('validates the exact TaskKey placeholders for each template kind', () => {
    expect(validateBranchTemplate(DefaultStandardBranchTemplate, 'standard')).toBe(true)
    expect(validateBranchTemplate(DefaultEpicBranchTemplate, 'epic')).toBe(true)
    expect(validateBranchTemplate(DefaultIsolatedChildBranchTemplate, 'isolated_child')).toBe(true)
    expect(validateBranchTemplate('feature/{taskKey}-{title}', 'standard')).toBe(false)
    expect(validateBranchTemplate('feature/{taskKey}/{epicTaskKey}', 'isolated_child')).toBe(false)
  })
})
