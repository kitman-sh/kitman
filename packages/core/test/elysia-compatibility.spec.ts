import { Elysia } from 'elysia'
import { describe, expect, test } from 'vitest'
import { standard } from '../src/schema'
import { WorkspaceCreate } from '../src/workspace'

const app = new Elysia().post('/workspaces', ({ body }) => body, {
  body: standard(WorkspaceCreate)
})

describe('Elysia compatibility', () => {
  test('accepts WorkspaceCreate as an Elysia body schema', async () => {
    const response = await app.handle(
      new Request('http://localhost/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Kitman' })
      })
    )

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ name: 'Kitman' })
  })

  test('rejects invalid WorkspaceCreate bodies', async () => {
    const response = await app.handle(
      new Request('http://localhost/workspaces', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: '' })
      })
    )

    expect(response.status).toBe(422)
  })
})
