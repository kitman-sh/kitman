import { KitmanEffectClient, type KitmanFetch } from '@kitman-sh/sdk/effect'
import { describe, expect, test, vi } from 'vitest'
import {
  BrowserRequestError,
  browserFetchJson,
  browserRequest,
  kitmanRequest,
  requestErrorKind,
  requestErrorMessage
} from './browser-request'

describe('browser request interface', () => {
  test('returns successful Eden data', async () => {
    await expect(browserRequest('listTasks', Promise.resolve({ data: ['task-1'], error: null }))).resolves.toEqual([
      'task-1'
    ])
  })

  test.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [503, 'http']
  ] as const)('normalizes HTTP %i as %s', async (status, kind) => {
    const request = browserRequest('getTask', Promise.resolve({ data: null, error: { value: { status } } }))
    await expect(request).rejects.toMatchObject({ name: 'BrowserRequestError', operation: 'getTask', kind, status })
  })

  test('returns null only for explicitly optional statuses', async () => {
    const result = await browserRequest('getOptionalTask', Promise.resolve({ data: null, error: { status: 404 } }), {
      optionalStatuses: [404]
    })

    expect(result).toBeNull()
  })

  test('distinguishes network failure, abort, and invalid success responses', async () => {
    await expect(browserRequest('network', Promise.reject(new TypeError('fetch failed')))).rejects.toMatchObject({
      kind: 'network'
    })
    await expect(
      browserRequest('abort', Promise.reject(new DOMException('stopped', 'AbortError')))
    ).rejects.toMatchObject({ kind: 'aborted' })
    await expect(browserRequest('empty', Promise.resolve({ data: null, error: null }))).rejects.toMatchObject({
      kind: 'invalid_response'
    })
  })

  test('routes fetch JSON through the same normalized semantics', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 403 })))
    await expect(browserFetchJson('updateTask', '/v1/tasks/task-1')).rejects.toEqual(
      expect.objectContaining<Partial<BrowserRequestError>>({ kind: 'forbidden', status: 403 })
    )
    vi.unstubAllGlobals()
  })
})

describe('kitmanRequest', () => {
  const client = (fetch: KitmanFetch) => new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch })

  test('fails an SDK call the API refuses with its status and its own message', async () => {
    const refused = client(() =>
      Promise.resolve(
        Response.json({ error: { code: 'forbidden', message: 'Ask an admin for access.' } }, { status: 403 })
      )
    )

    await expect(kitmanRequest('listSecrets', refused.listSecrets('ws-1'))).rejects.toMatchObject({
      name: 'BrowserRequestError',
      kind: 'forbidden',
      status: 403,
      message: 'Ask an admin for access.'
    })
  })

  test('fails an unreachable API as a network error, and an aborted call as aborted, aborting its fetch', async () => {
    const unreachable = client(() => Promise.reject(new TypeError('fetch failed')))

    await expect(
      kitmanRequest('rejectProposal', unreachable.rejectProposal('p-1', { revisionId: 'r-1' }))
    ).rejects.toMatchObject({
      kind: 'network'
    })

    const signals: AbortSignal[] = []

    const silent = client((_input, init) => {
      if (init?.signal) signals.push(init.signal)

      return new Promise<Response>(() => {})
    })

    const abort = new AbortController()
    const pending = kitmanRequest('rejectProposal', silent.rejectProposal('p-1', { revisionId: 'r-1' }), abort.signal)
    abort.abort()

    await expect(pending).rejects.toMatchObject({ kind: 'aborted' })
    expect(signals.map(signal => signal.aborted)).toEqual([true])
  })
})

describe('requestErrorMessage', () => {
  test('prefers the API 4xx message, hides 5xx internals, and never leaks URLs', () => {
    const apiBody = { value: { error: { code: 'forbidden', message: 'Workspace admin required.' } } }
    expect(requestErrorMessage('forbidden', 403, apiBody)).toBe('Workspace admin required.')
    expect(requestErrorMessage('http', 500, { data: { error: { message: 'pg: relation missing' } } })).toMatch(
      /trouble/
    )
    expect(requestErrorMessage('http', 409)).toMatch(/Refresh/)
    expect(requestErrorMessage(requestErrorKind(404), 404)).toMatch(/couldn’t be found/)
    expect(requestErrorMessage(requestErrorKind(undefined))).toMatch(/connection/)
    expect(new BrowserRequestError('listTasks', 'forbidden', { status: 403 }).message).not.toContain('listTasks')
  })
})
