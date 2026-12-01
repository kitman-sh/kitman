import type { WorkspaceUpdate } from '@kitman/core'
import { ImageUrl, Slug } from '@kitman/core/browser'
import * as Schema from 'effect/Schema'
import { imageUrlError } from './profile-settings'

export type WorkspaceDraft = { name: string; slug: string; logo: string }

type WorkspaceDetails = { readonly name: string; readonly slug: string; readonly logo?: string }

export type WorkspaceEdit =
  | { readonly ok: true; readonly update: WorkspaceUpdate }
  | { readonly ok: false; readonly errors: Partial<Record<keyof WorkspaceDraft, string>> }

const isSlug = Schema.is(Slug)

const isImageUrl = Schema.is(ImageUrl)

export const workspaceDraft = (workspace: WorkspaceDetails): WorkspaceDraft => ({
  name: workspace.name,
  slug: workspace.slug,
  logo: workspace.logo ?? ''
})

export function workspaceEdit(workspace: WorkspaceDetails, draft: WorkspaceDraft): WorkspaceEdit {
  const name = draft.name.trim()
  const slug = draft.slug.trim()
  const logo = draft.logo.trim()

  const errors = {
    ...(name.length === 0 || name.length > 120
      ? { name: 'Enter a Workspace name of at most 120 characters.' }
      : undefined),
    ...(isSlug(slug) ? undefined : { slug: 'Use lowercase letters, digits and single hyphens between them.' }),
    ...(logo.length > 0 && !isImageUrl(logo) ? { logo: imageUrlError } : undefined)
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors }

  const renamed = name !== workspace.name

  return {
    ok: true,
    update: {
      ...(renamed ? { name } : undefined),
      // The API derives the slug from a new name unless it is given one.
      ...(renamed || slug !== workspace.slug ? { slug } : undefined),
      ...(logo === (workspace.logo ?? '') ? undefined : { logo: logo.length === 0 ? null : logo })
    }
  }
}
