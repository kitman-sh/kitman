import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { writeAuthStore } from './auth'
import { runEffect } from './commands'
import { writeUserConfig } from './config'
import { chdirScoped, cliTest, failureMessage, fakeFetch, join, logged, withFetch, writeText } from './test-support'

const apiUrl = 'https://api.kitman.test'

const presignedUrl = 'https://upload.example/presigned'

const doo69Id = '01a27ae5-60aa-77dd-9a1e-8a4a6e70c880'

const doo69 = {
  id: doo69Id,
  key: 'GLO-69',
  taskKey: 'GLO-69',
  workspaceId: 'ws-globex',
  teamId: 'team-globex',
  number: 69,
  title: 'Design source files',
  state: { id: 'state-1', name: 'Todo', category: 'unstarted', color: '#888888' },
  priority: 'none',
  creator: { type: 'human', id: 'user-1' },
  origin: { kind: 'manual' },
  acceptanceCriteria: [],
  labels: [],
  revision: 1,
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z'
}

const pendingAsset = {
  id: 'asset-1',
  workspaceId: 'ws-globex',
  teamId: 'team-globex',
  taskId: doo69Id,
  filename: 'design.md',
  contentType: 'application/octet-stream',
  byteSize: 6,
  checksumSha256: '5f2e3b1a4c2d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f',
  status: 'pending',
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  createdAt: '2026-12-15T00:00:00.000Z',
  updatedAt: '2026-12-15T00:00:00.000Z'
}

/** RustFS's answer to a presigned PUT that lacks a header the URL was signed with. */
const missingSignedHeader = (name: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code><Message>missing signed header: ${name}</Message></Error>`,
    { status: 403, headers: { 'content-type': 'application/xml' } }
  )

/** Storage as RustFS answers a URL Kitman signed over content-type and content-length. */
const signedStorage = (init: RequestInit | undefined) => {
  // fetch derives content-length from the body.
  const byteSize = init?.body instanceof Blob ? init.body.size : undefined

  if (new Headers(init?.headers).get('content-type') !== pendingAsset.contentType)
    return missingSignedHeader('content-type')

  if (byteSize !== pendingAsset.byteSize) return missingSignedHeader('content-length')

  return new Response(null, { status: 200 })
}

/** The API as prod answered it: a bare key is not found on /tasks, but the Workspace's Task route resolves it. */
const globexApi = (storage: (init: RequestInit | undefined) => Response = signedStorage) =>
  fakeFetch((url, init) => {
    if (url === presignedUrl) return storage(init)

    const route = `${init?.method ?? 'GET'} ${new URL(url).pathname}`

    if (
      route === 'GET /v1/workspaces/ws-globex/tasks/GLO-69' ||
      route === `GET /v1/workspaces/ws-globex/tasks/${doo69Id}`
    )
      return Response.json(doo69)

    if (route === `GET /v1/tasks/${doo69Id}`) return Response.json(doo69)

    if (route === `POST /v1/tasks/${doo69Id}/assets`)
      return Response.json({
        asset: pendingAsset,
        upload: {
          method: 'PUT',
          url: presignedUrl,
          expiresAt: '2026-12-15T00:15:00.000Z',
          headers: { 'content-type': pendingAsset.contentType }
        }
      })

    if (route === 'POST /v1/task-assets/asset-1/complete')
      return Response.json({ asset: { ...pendingAsset, status: 'available' } })

    return Response.json({ error: { message: 'Task not found' } }, { status: 404 })
  })

const inGlobexProject = (root: string) =>
  Effect.gen(function* () {
    yield* chdirScoped(root)
    yield* writeAuthStore({ sessions: { [apiUrl]: { accessToken: 'token' } } })
    yield* writeUserConfig({ apiUrl, activeWorkspaceId: 'ws-home', activeTeamId: 'team-home' })
    yield* writeUserConfig({ activeWorkspaceId: 'ws-globex' }, join(root, '.kitman/config.json'))
  })

describe('KIT-925 task commands in a directory whose config names a Workspace', () => {
  it.live('task show resolves a key of the configured Workspace', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* inGlobexProject(root)

        const failure = yield* failureMessage(runEffect(['task', 'show', 'GLO-69']).pipe(withFetch(globexApi())))

        expect(failure).toBeUndefined()
        expect(yield* logged).toContain('Design source files')
      })
    )
  )

  it.live('task show resolves a lowercase key of the configured Workspace', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* inGlobexProject(root)

        const failure = yield* failureMessage(runEffect(['task', 'show', 'glo-69']).pipe(withFetch(globexApi())))

        expect(failure).toBeUndefined()
        expect(yield* logged).toContain('Design source files')
      })
    )
  )

  it.live('task upload-asset sends the content type and length its URL was signed with', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* inGlobexProject(root)
        const sourcePath = join(root, 'design.md')
        yield* writeText(sourcePath, 'design')

        const failure = yield* failureMessage(
          runEffect(['task', 'upload-asset', doo69Id, sourcePath]).pipe(withFetch(globexApi()))
        )

        expect(failure).toBeUndefined()
        expect(yield* logged).toContain('Asset uploaded: asset-1')
      })
    )
  )

  it.live('task upload-asset resolves a key of the configured Workspace', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* inGlobexProject(root)
        const sourcePath = join(root, 'design.md')
        yield* writeText(sourcePath, 'design')

        const failure = yield* failureMessage(
          runEffect(['task', 'upload-asset', 'GLO-69', sourcePath]).pipe(withFetch(globexApi()))
        )

        expect(failure).toBeUndefined()
        expect(yield* logged).toContain('Asset uploaded: asset-1')
      })
    )
  )

  it.live('task upload-asset says why storage refused the upload', () =>
    cliTest(root =>
      Effect.gen(function* () {
        yield* inGlobexProject(root)
        const sourcePath = join(root, 'design.md')
        yield* writeText(sourcePath, 'design')

        const failure = yield* failureMessage(
          runEffect(['task', 'upload-asset', doo69Id, sourcePath]).pipe(
            withFetch(globexApi(() => missingSignedHeader('x-amz-checksum-sha256')))
          )
        )

        expect(failure).toBe(
          'Asset upload failed with 403: SignatureDoesNotMatch: missing signed header: x-amz-checksum-sha256'
        )
      })
    )
  )
})
