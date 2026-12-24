import { describe, expect, it } from '@effect/vitest'
import { jsonSchema } from '@kitman/core/schema'
import * as Effect from 'effect/Effect'
import { createAuth, createBetterAuthDb } from './auth'
import { ProfileAvatarSource, ProfileAvatarSources, SetProfileAvatarFromSourceBody } from './profile-avatar-sources'

describe('the profile avatar sources in the auth reference', () => {
  it.effect('describes both endpoints by their Effect schemas', () =>
    Effect.gen(function* () {
      const db = createBetterAuthDb('postgres://unused')
      const auth = createAuth({ db, secret: 'test-only-better-auth-secret', baseURL: 'http://localhost:3000' })

      const reference = yield* Effect.promise(() => auth.api.generateOpenAPISchema()).pipe(
        Effect.ensuring(Effect.promise(() => db.$client.end()))
      )

      const read = reference.paths['/profile/avatar-sources']?.get
      const set = reference.paths['/profile/avatar-from-source']?.post

      expect(read?.responses?.['200']?.content?.['application/json']?.schema).toEqual(jsonSchema(ProfileAvatarSources))
      expect(set?.requestBody?.required).toBe(true)
      expect(set?.requestBody?.content['application/json']?.schema).toEqual(jsonSchema(SetProfileAvatarFromSourceBody))
      expect(set?.responses?.['200']?.content?.['application/json']?.schema).toEqual(jsonSchema(ProfileAvatarSource))
    })
  )
})
