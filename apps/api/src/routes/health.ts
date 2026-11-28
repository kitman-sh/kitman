import * as Schema from 'effect/Schema'
import { standardResponse } from '@kitman/core/schema'
import { Elysia } from 'elysia'
import type { AppConfigValue } from '../infra/config'

/** Health, naming the release and commit the image was built from when its build baked them in. */
export const healthRoutes = (build: AppConfigValue['build'] = {}) =>
  new Elysia({ tags: ['Health'] }).get('/health', () => ({ ok: true, service: 'kitman-api', ...build }), {
    response: {
      200: standardResponse(
        Schema.Struct({
          ok: Schema.Boolean,
          service: Schema.String,
          version: Schema.optionalKey(Schema.String),
          commit: Schema.optionalKey(Schema.String)
        })
      )
    }
  })
