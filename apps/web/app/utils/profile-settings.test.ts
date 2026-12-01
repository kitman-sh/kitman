import { describe, expect, test } from 'vitest'
import { imagePreview, profileDraft, profileEdit } from './profile-settings'

const me = {
  displayName: 'Ada Lovelace',
  email: 'ada@example.test',
  avatarUrl: 'https://example.test/ada.png',
  timezone: 'Europe/London'
}

describe('profile settings', () => {
  test('a draft starts from the profile, with empty fields for what is not set', () => {
    expect(profileDraft(me)).toEqual({
      name: 'Ada Lovelace',
      image: 'https://example.test/ada.png',
      timezone: 'Europe/London'
    })
    expect(profileDraft({})).toEqual({ name: '', image: '', timezone: '' })
  })

  test('sends only the changed fields, and null to remove the avatar', () => {
    expect(profileEdit(me, { name: ' Ada King ', image: '', timezone: 'Europe/London' })).toEqual({
      ok: true,
      update: { name: 'Ada King', image: null }
    })
    expect(profileEdit({}, { name: 'Ada', image: '', timezone: 'Asia/Tokyo' })).toEqual({
      ok: true,
      update: { name: 'Ada', timezone: 'Asia/Tokyo' }
    })
  })

  test('an emptied time zone is left as it was, since a time zone cannot be removed', () => {
    expect(profileEdit(me, { ...profileDraft(me), timezone: '' })).toEqual({ ok: true, update: {} })
  })

  test('previews an avatar only once it is an http or https address', () => {
    expect(imagePreview(' https://example.test/ada.png ')).toBe('https://example.test/ada.png')
    expect(imagePreview('https:')).toBeUndefined()
    expect(imagePreview('ada.png')).toBeUndefined()
  })

  test('an unchanged draft is no edit', () => {
    expect(profileEdit(me, profileDraft(me))).toEqual({ ok: true, update: {} })
  })

  test('names each field it refuses', () => {
    expect(profileEdit(me, { name: '  ', image: 'ftp://example.test/ada.png', timezone: 'Mars/Olympus_Mons' })).toEqual(
      {
        ok: false,
        errors: {
          name: 'Enter a display name.',
          image: 'Enter an http or https address of an image, or leave it empty.',
          timezone: 'Choose a time zone from the list.'
        }
      }
    )
  })
})
