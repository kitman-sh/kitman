import { toOpenAPISchema } from '@elysia/openapi'
import { describe, expect, test } from 'vitest'
import { kitmanApiContract } from './contract'

describe('Kitman API contract', () => {
  test('exposes the real TypeBox route schemas through OpenAPI', () => {
    const schema = toOpenAPISchema(kitmanApiContract)
    const operation = schema.paths['/v1/teams/{teamId}/tasks']?.get

    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'teamId',
          in: 'path',
          required: true,
          schema: expect.objectContaining({ type: 'string' })
        })
      ])
    )
    expect(operation?.responses?.[200]).toMatchObject({
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: { items: { type: 'array' } }
          }
        }
      }
    })
  })
})
