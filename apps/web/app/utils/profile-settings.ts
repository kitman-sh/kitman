import { ImageUrl, TimeZone } from '@kitman/core/browser'
import * as Schema from 'effect/Schema'

export type ProfileDraft = { name: string; image: string; timezone: string }

/** What /v1/auth/update-user takes; null removes the avatar. */
export type ProfileUpdate = { readonly name?: string; readonly image?: string | null; readonly timezone?: string }

type Profile = { readonly displayName?: string; readonly avatarUrl?: string; readonly timezone?: string }

export type ProfileEdit =
  | { readonly ok: true; readonly update: ProfileUpdate }
  | { readonly ok: false; readonly errors: Partial<Record<keyof ProfileDraft, string>> }

const isImageUrl = Schema.is(ImageUrl)

const isTimeZone = Schema.is(TimeZone)

export const imageUrlError = 'Enter an http or https address of an image, or leave it empty.'

export const profileDraft = (profile: Profile): ProfileDraft => ({
  name: profile.displayName ?? '',
  image: profile.avatarUrl ?? '',
  timezone: profile.timezone ?? ''
})

export function profileEdit(profile: Profile, draft: ProfileDraft): ProfileEdit {
  const name = draft.name.trim()
  const image = draft.image.trim()
  const timezone = draft.timezone

  const errors = {
    ...(name.length === 0 || name.length > 240 ? { name: 'Enter a display name.' } : undefined),
    ...(image.length > 0 && !isImageUrl(image) ? { image: imageUrlError } : undefined),
    ...(timezone.length > 0 && !isTimeZone(timezone) ? { timezone: 'Choose a time zone from the list.' } : undefined)
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors }

  return {
    ok: true,
    update: {
      ...(name === (profile.displayName ?? '') ? undefined : { name }),
      ...(image === (profile.avatarUrl ?? '') ? undefined : { image: image.length === 0 ? null : image }),
      ...(timezone.length === 0 || timezone === (profile.timezone ?? '') ? undefined : { timezone })
    }
  }
}

/** Every IANA time zone this browser knows, with the one already chosen kept when it does not know it. */
export function timeZoneChoices(chosen: string): string[] {
  const known = Intl.supportedValuesOf('timeZone')

  return chosen.length === 0 || known.includes(chosen) ? known : [chosen, ...known]
}

/** An image address to preview; undefined while it is no http or https address, so typing requests nothing. */
export const imagePreview = (address: string) => {
  const trimmed = address.trim()

  return isImageUrl(trimmed) ? trimmed : undefined
}

/** The browser's own time zone; read it only after mounting, since the server has another. */
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
