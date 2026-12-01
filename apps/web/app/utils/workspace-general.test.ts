import { describe, expect, test } from 'vitest'
import { workspaceDraft, workspaceEdit } from './workspace-general'

const workspace = { name: 'Acme', slug: 'acme', logo: 'https://example.test/acme.png' }

describe('workspace general settings', () => {
  test('a draft starts from the Workspace, with an empty logo when it has none', () => {
    expect(workspaceDraft(workspace)).toEqual({ name: 'Acme', slug: 'acme', logo: 'https://example.test/acme.png' })
    expect(workspaceDraft({ name: 'Acme', slug: 'acme' })).toEqual({ name: 'Acme', slug: 'acme', logo: '' })
  })

  test('a new name keeps the slug unless the slug changed too', () => {
    expect(workspaceEdit(workspace, { ...workspaceDraft(workspace), name: 'Acme Labs' })).toEqual({
      ok: true,
      update: { name: 'Acme Labs', slug: 'acme' }
    })
    expect(workspaceEdit(workspace, { ...workspaceDraft(workspace), slug: ' acme-labs ' })).toEqual({
      ok: true,
      update: { slug: 'acme-labs' }
    })
  })

  test('sends null to remove the logo, and an unchanged draft is no edit', () => {
    expect(workspaceEdit(workspace, { ...workspaceDraft(workspace), logo: '' })).toEqual({
      ok: true,
      update: { logo: null }
    })
    expect(workspaceEdit(workspace, workspaceDraft(workspace))).toEqual({ ok: true, update: {} })
  })

  test('names each field it refuses', () => {
    expect(workspaceEdit(workspace, { name: '', slug: 'Acme Labs', logo: 'acme.png' })).toEqual({
      ok: false,
      errors: {
        name: 'Enter a Workspace name of at most 120 characters.',
        slug: 'Use lowercase letters, digits and single hyphens between them.',
        logo: 'Enter an http or https address of an image, or leave it empty.'
      }
    })
  })
})
