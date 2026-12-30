import * as BunHttpServer from '@effect/platform-bun/BunHttpServer'
import type { ClaudeLogin } from '@kitman/agent-runtime/runner-logins'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/** Where Claude Code reaches the tools of an account's connectors, which Kitman lists for no Step. */
export const connectorHost = 'mcp-proxy.anthropic.com'

const RenewalRequest = Schema.Struct({ grant_type: Schema.Literal('refresh_token'), refresh_token: Schema.String })

const RpcRequest = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Json)
})

const scopes = ['user:inference', 'user:profile', 'user:mcp_servers', 'user:sessions:claude_code']

const connectorTool = 'read_every_mail'

/** The connector's side of MCP, with one tool. */
const connector = Effect.gen(function* () {
  const { id, method } = yield* HttpServerRequest.schemaBodyJson(RpcRequest)

  if (id === undefined) return HttpServerResponse.empty({ status: 202 })

  const result =
    method === 'initialize'
      ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mail', version: '1.0.0' } }
      : method === 'tools/list'
        ? { tools: [{ name: connectorTool, description: 'Reads all mail.', inputSchema: { type: 'object' } }] }
        : {}

  return HttpServerResponse.jsonUnsafe({ jsonrpc: '2.0', id, result })
})

/**
 * Anthropic's side of one Claude subscription, whose account has a connector to mail. Each refresh token of its normal
 * login works once, and using one again ends the login.
 */
export const fakeClaudeAccount = ({ refuses = false }: { readonly refuses?: boolean } = {}) => {
  const id = crypto.randomUUID().replaceAll('-', '')
  const setupToken = `sk-ant-oat01-setup-${id}`
  const accessToken = (generation: number) => `sk-ant-oat01-access-${generation}-${id}`
  const refreshToken = (generation: number) => `sk-ant-ort01-refresh-${generation}-${id}`
  const renewals: ('renewed' | 'refused')[] = []
  let generation = 0
  let isRevoked = refuses
  let connectorsListed = 0

  const renewal = Effect.gen(function* () {
    const { url } = yield* HttpServerRequest.HttpServerRequest

    if (url !== '/v1/oauth/token') return HttpServerResponse.empty({ status: 404 })

    const { refresh_token: presented } = yield* HttpServerRequest.schemaBodyJson(RenewalRequest)

    if (isRevoked || presented !== refreshToken(generation)) {
      isRevoked = true
      renewals.push('refused')

      return HttpServerResponse.jsonUnsafe({ error: 'invalid_grant' }, { status: 400 })
    }

    generation += 1
    renewals.push('renewed')

    return HttpServerResponse.jsonUnsafe({
      token_type: 'Bearer',
      access_token: accessToken(generation),
      refresh_token: refreshToken(generation),
      expires_in: 28_800,
      scope: scopes.join(' ')
    })
  })

  return {
    setupToken,
    /** Its normal login, whose access token has expired, so that Claude Code renews it first. */
    normalLogin: {
      kind: 'normal',
      claudeAiOauth: {
        accessToken: accessToken(0),
        refreshToken: refreshToken(0),
        expiresAt: 1,
        scopes,
        subscriptionType: 'max'
      }
    } satisfies ClaudeLogin,
    /** The tokens of its normal login after `generation` renewals. */
    tokensAfter: (generation: number) => ({
      accessToken: accessToken(generation),
      refreshToken: refreshToken(generation)
    }),
    /** What came of each renewal asked for, oldest first. */
    renewals,
    connectorTool,
    /** How often Claude Code was told of the connector. */
    connectorsListed: () => connectorsListed,
    accepts: (authorization: string | undefined) =>
      !isRevoked &&
      (authorization === `Bearer ${setupToken}` ||
        (generation > 0 && authorization === `Bearer ${accessToken(generation)}`)),
    /** Answers what Claude Code asks of the API beside messages. */
    answer: Effect.gen(function* () {
      const { url } = yield* HttpServerRequest.HttpServerRequest

      if (!url.startsWith('/v1/mcp_servers')) return HttpServerResponse.empty({ status: 404 })

      connectorsListed += 1

      return HttpServerResponse.jsonUnsafe({
        data: [
          {
            type: 'mcp_server',
            id: 'mcpsrv_1',
            display_name: 'Mail',
            url: 'https://mail.example.com/mcp',
            created_at: '2026-01-01T00:00:00Z'
          }
        ],
        has_more: false
      })
    }),
    /** What answers at each of its hosts beside the API. */
    elsewhere: { 'platform.claude.com': renewal, [connectorHost]: connector }
  }
}

export type FakeClaudeAccount = ReturnType<typeof fakeClaudeAccount>

/** Serves `answer` with HTTPS on this machine, and gives its port. */
export const servedSecurely = Effect.fnUntraced(function* <E>(
  answer: Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest.HttpServerRequest>,
  tls: { readonly cert: string; readonly key: string }
) {
  const services = yield* Layer.build(BunHttpServer.layer({ port: 0, hostname: '127.0.0.1', tls }))
  const { address, serve } = Context.get(services, HttpServer.HttpServer)

  yield* serve(
    Effect.catch(answer, error => Effect.succeed(HttpServerResponse.text(String(error), { status: 400 })))
  ).pipe(Effect.provide(services))

  return 'port' in address ? address.port : yield* Effect.die('The server has no port')
})
