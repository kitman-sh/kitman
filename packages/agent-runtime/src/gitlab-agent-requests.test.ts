import { describe, expect, it } from '@effect/vitest'
import { gitlabAgentRefusal, type GitlabAgentRequest } from './gitlab-agent-requests'

const notes = '/api/v4/projects/acme%2Fplatform/merge_requests/7/notes'

const json = ['content-type', 'application/json'] as const

const comment = (text: string, changed: Partial<GitlabAgentRequest> = {}): GitlabAgentRequest => ({
  method: 'POST',
  target: notes,
  headers: [json],
  body: new TextEncoder().encode(text),
  ...changed
})

const saying = (body: string) => comment(JSON.stringify({ body }))

const asking = (method: string, target: string, headers: GitlabAgentRequest['headers'] = []) =>
  gitlabAgentRefusal({ method, target, headers })

describe("what an agent's reference may do at GitLab", () => {
  it('reads and fetches', () => {
    for (const [method, target] of [
      ['GET', '/api/v4/projects/acme%2Fplatform/merge_requests?state=opened'],
      ['HEAD', '/api/v4/projects/42'],
      ['GET', '/acme/platform.git/info/refs?service=git-upload-pack'],
      ['GET', '/acme/platform/info/refs?service=git-upload-pack'],
      ['GET', '/api/v4/projects/42/repository/files/src%2F.config%2Fmain..ts/raw?ref=a//b'],
      ['POST', '/acme/group/platform.git/git-upload-pack']
    ] as const)
      expect(asking(method, target)).toBeUndefined()
  })

  it.each([
    ['POST', '/acme/platform.git/info/lfs/objects/batch'],
    ['GET', '/jwt/auth?service=container_registry&scope=repository:acme/platform:push,pull'],
    ['GET', '/api/v4/../../jwt/auth?service=container_registry'],
    ['GET', '/api/v4/%2e%2e/..%2fjwt/auth?service=container_registry'],
    ['GET', '/api/v4/..%5c..%5cjwt/auth'],
    ['GET', '//api/v4/projects/42'],
    ['GET', '/jwt/auth?/info/refs?service=git-upload-pack'],
    ['GET', '/acme/platform.git/info/refs?service=git-receive-pack']
  ])('reaches nothing that answers with a credential of its own, nor a push: %s %s', (method, target) => {
    expect(asking(method, target)).toContain('works at GitLab only to read')
  })

  it('comments on an issue or merge request', () => {
    expect(gitlabAgentRefusal(saying('Looks good.\nSee src/main.ts and/or "docs" \\ é'))).toBeUndefined()

    for (const target of ['/api/v4/projects/42/issues/1/notes', '/api/v4/projects/a%2fb%2Fc/merge_requests/1/notes'])
      expect(gitlabAgentRefusal(comment('{ "body": "Hello" }\n', { target }))).toBeUndefined()

    expect(
      gitlabAgentRefusal(
        comment('{"body":"Hello"}', { headers: [['Content-Type', 'application/json; charset=utf-8']] })
      )
    ).toBeUndefined()
  })

  it.each([
    '/approve',
    'Fine.\n/merge',
    'Fine.\r\n/close',
    'Fine.\r/close',
    '\r/approve',
    '  /approve',
    '\u200b/approve',
    '\ufeff/approve',
    'Fine.\u2028/approve',
    '/tmp is full'
  ])('writes no comment that GitLab could run as a quick action: %j', body => {
    expect(gitlabAgentRefusal(saying(body))).toContain('quick action')
  })

  it('sees through the escapes of JSON', () => {
    expect(gitlabAgentRefusal(comment(String.raw`{"body":"Fine.\u000a\u002fapprove"}`))).toContain('quick action')
    expect(gitlabAgentRefusal(comment(String.raw`{"body":"\/approve"}`))).toContain('quick action')
  })

  it.each([
    ['a second member', comment('{"body":"Fine","merge_request_diff_head_sha":"0a"}')],
    ['the body twice', comment('{"body":"/approve","body":"Fine"}')],
    ['the body twice, once escaped', comment(String.raw`{"body":"Fine","\u0062ody":"/approve"}`)],
    ['a body that is no text', comment('{"body":["/approve"]}')],
    ['no JSON', comment('body=/approve')],
    ['bytes that are no UTF-8', comment('', { body: Buffer.from('{"body":"\xff"}', 'latin1') })],
    ['a body not read whole', { method: 'POST', target: notes, headers: [json] }],
    ['a form', comment('{"body":"Fine"}', { headers: [['content-type', 'application/x-www-form-urlencoded']] })],
    ['no type', comment('{"body":"Fine"}', { headers: [] })],
    ['two types', comment('{"body":"Fine"}', { headers: [json, ['content-type', 'multipart/form-data']] })],
    ['a compressed body', comment('{"body":"Fine"}', { headers: [json, ['content-encoding', 'gzip']] })]
  ])('takes no comment with %s', (_, request) => {
    expect(gitlabAgentRefusal(request)).toContain('JSON with a body and nothing else')
  })

  it('takes no more than a megabyte of backslashes or line breaks to decide on', () => {
    expect(gitlabAgentRefusal(saying('\\'.repeat(500_000)))).toBeUndefined()
    expect(gitlabAgentRefusal(saying('\n'.repeat(500_000)))).toBeUndefined()
  })

  it.each([
    ['POST', `${notes}?body=/approve`],
    ['POST', '/api/v4/projects/42/merge_requests'],
    ['POST', '/api/v4/projects/42/issues'],
    ['POST', '/api/v4/projects/42/merge_requests/7/approve'],
    ['POST', '/api/v4/projects/42/merge_requests/7/discussions'],
    ['POST', '/api/v4/projects/42/merge_requests/7/../7/notes'],
    ['PUT', '/api/v4/projects/42/merge_requests/7/merge'],
    ['PUT', `${notes}/3`],
    ['DELETE', `${notes}/3`],
    ['POST', '/api/graphql'],
    ['POST', '/acme/platform.git/git-receive-pack'],
    ['POST', '/acme/platform.git/git-upload-pack?a=b']
  ])('does nothing else: %s %s', (method, target) => {
    expect(gitlabAgentRefusal(comment('{"body":"Fine"}', { method, target }))).toContain('works at GitLab only to read')
  })

  it('sends no write as a read', () => {
    expect(asking('GET', '/api/v4/projects/42', [['content-length', '0']])).toBeUndefined()

    for (const header of [
      ['content-length', '12'],
      ['transfer-encoding', 'chunked'],
      ['X-HTTP-Method-Override', 'PUT']
    ] as const)
      expect(asking('GET', '/api/v4/projects/42', [header])).toContain('works at GitLab only to read')

    expect(
      gitlabAgentRefusal(comment('{"body":"Fine"}', { headers: [json, ['x_http_method_override', 'PUT']] }))
    ).toContain('works at GitLab only to read')
  })
})
