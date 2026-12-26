import { kitmanConfig } from '@kitman/core/config-provider'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { describe, expect, it } from '@effect/vitest'
import { AppConfig, AppConfigLive } from './config'

const baseConfig = {
  POSTGRES_URL: 'postgres://kitman:kitman@localhost:5432/kitman',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  BETTER_AUTH_URL: 'http://localhost:3000'
}

function loadConfig(config: Record<string, string>) {
  return Effect.runPromise(
    AppConfig.pipe(
      Effect.provide(AppConfigLive.pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config)))))
    )
  )
}

describe('AppConfig', () => {
  it.effect('is self-hosted unless KITMAN_HOSTING says cloud, and refuses any other hosting', () =>
    Effect.gen(function* () {
      expect((yield* Effect.promise(() => loadConfig(baseConfig))).hosting).toBe('self_hosted')
      expect((yield* Effect.promise(() => loadConfig({ ...baseConfig, KITMAN_HOSTING: 'cloud' }))).hosting).toBe(
        'cloud'
      )
      yield* Effect.promise(() =>
        expect(loadConfig({ ...baseConfig, KITMAN_HOSTING: 'saas' })).rejects.toThrow(
          'KITMAN_HOSTING must be cloud or self_hosted'
        )
      )
    })
  )

  it.effect('reads CORS origins without a path, and password sign-up only when asked for', () =>
    Effect.gen(function* () {
      const off = yield* Effect.promise(() =>
        loadConfig({ ...baseConfig, CORS_ORIGINS: 'https://kitman.example/app, http://localhost:3010' })
      )

      expect(off.corsOrigins).toEqual(['https://kitman.example', 'http://localhost:3010'])
      expect(off.passwordSignUp).toBe(false)

      const on = yield* Effect.promise(() => loadConfig({ ...baseConfig, KITMAN_ENABLE_PASSWORD_SIGN_UP: 'true' }))
      expect(on.passwordSignUp).toBe(true)
    })
  )

  it.effect(
    "refuses the repository's example secrets at an address others can reach, and says what to set instead",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = new URL('../../../../', import.meta.url).pathname
        const names = ['BETTER_AUTH_SECRET', 'KITMAN_CREDENTIAL_ENCRYPTION_KEY', 'KITMAN_SECRET_KEYRING'] as const

        const written = yield* Effect.forEach(['.env.example', 'docker-compose.yml'], file =>
          fs.readFileString(root + file)
        )

        const examples = names.flatMap(name =>
          // Written as it is, or as what Compose takes when the variable isn't set: `${NAME:-value}`.
          [
            ...written
              .join('\n')
              .matchAll(new RegExp(`^\\s*${name}(?:=|: )(?:\\$\\{${name}:-)?([^$\\s}]+)\\}?$`, 'gmu'))
          ].map(([, value = '']) => ({ name, value }))
        )

        const elsewhere = {
          ...baseConfig,
          BETTER_AUTH_URL: 'https://api.kitman.example',
          KITMAN_WEB_URL: 'https://kitman.example'
        }

        const reason = (settings: Record<string, string>) =>
          Effect.promise(() => loadConfig(settings).then(() => 'starts', String))

        expect(examples.length).toBeGreaterThan(0)

        for (const { name, value } of examples) {
          expect(yield* reason({ ...elsewhere, [name]: value })).toContain(`${name}: `)
          expect(yield* reason({ ...elsewhere, BETTER_AUTH_URL: 'http://localhost:3000', [name]: value })).toContain(
            name
          )
          expect(yield* reason({ ...elsewhere, BETTER_AUTH_URL: 'http://192.168.1.4:3000', [name]: value })).toContain(
            name
          )
          expect(yield* reason({ ...baseConfig, [name]: value })).toBe('starts')
          expect(yield* reason({ ...baseConfig, BETTER_AUTH_URL: 'http://127.0.0.1:3002', [name]: value })).toBe(
            'starts'
          )
        }

        expect(yield* reason(elsewhere)).toBe('starts')
        expect(
          yield* reason({
            ...elsewhere,
            KITMAN_SECRET_KEYRING: `main:${'b'.repeat(43)}=,local-dev:a2tra2tra2tra2tra2tra2tra2tra2tra2tra2tra2s=`
          })
        ).toBe('starts')
      }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect(
    'disables OpenAPI by default in production unless KITMAN_ENABLE_OPENAPI=true, and reads optional metrics token',
    () =>
      Effect.gen(function* () {
        const dev = yield* Effect.promise(() => loadConfig(baseConfig))
        expect(dev.enableOpenApi).toBe(true)
        expect(dev.metricsToken).toBeUndefined()

        const prod = yield* Effect.promise(() => loadConfig({ ...baseConfig, NODE_ENV: 'production' }))
        expect(prod.enableOpenApi).toBe(false)

        const prodEnabled = yield* Effect.promise(() =>
          loadConfig({
            ...baseConfig,
            NODE_ENV: 'production',
            KITMAN_ENABLE_OPENAPI: 'true',
            KITMAN_METRICS_TOKEN: '  metrics-secret  '
          })
        )

        expect(prodEnabled.enableOpenApi).toBe(true)
        expect(prodEnabled.metricsToken && Redacted.value(prodEnabled.metricsToken)).toBe('metrics-secret')
      })
  )

  it.effect('fails when the secret that signs sessions is empty', () =>
    Effect.asVoid(
      Effect.promise(() =>
        expect(loadConfig({ ...baseConfig, BETTER_AUTH_SECRET: ' ' })).rejects.toThrow('BETTER_AUTH_SECRET is empty')
      )
    )
  )

  it.effect('fails when only GitHub client ID is configured', () =>
    Effect.asVoid(
      Effect.promise(() =>
        expect(
          loadConfig({
            ...baseConfig,
            GITHUB_CLIENT_ID: 'github-client-id'
          })
        ).rejects.toThrow('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured together')
      )
    )
  )

  it.effect('fails when only GitHub client secret is configured', () =>
    Effect.asVoid(
      Effect.promise(() =>
        expect(
          loadConfig({
            ...baseConfig,
            GITHUB_CLIENT_SECRET: 'github-client-secret'
          })
        ).rejects.toThrow('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured together')
      )
    )
  )

  it.effect('fails when GitHub client ID is blank', () =>
    Effect.asVoid(
      Effect.promise(() =>
        expect(
          loadConfig({
            ...baseConfig,
            GITHUB_CLIENT_ID: '   ',
            GITHUB_CLIENT_SECRET: 'github-client-secret'
          })
        ).rejects.toThrow('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured together')
      )
    )
  )

  it.effect('fails when GitHub client secret is blank', () =>
    Effect.asVoid(
      Effect.promise(() =>
        expect(
          loadConfig({
            ...baseConfig,
            GITHUB_CLIENT_ID: 'github-client-id',
            GITHUB_CLIENT_SECRET: '   '
          })
        ).rejects.toThrow('GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured together')
      )
    )
  )

  it.effect('trims GitHub OAuth values before storing config', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() =>
        loadConfig({
          ...baseConfig,
          GITHUB_CLIENT_ID: '  github-client-id  ',
          GITHUB_CLIENT_SECRET: '  github-client-secret  '
        })
      )

      expect(config.githubClientId).toBe('github-client-id')
      expect(Redacted.isRedacted(config.githubClientSecret)).toBe(true)
    })
  )

  it.effect('fails when GitLab OAuth is half configured', () =>
    Effect.gen(function* () {
      for (const half of [{ GITLAB_CLIENT_ID: 'gitlab-client-id' }, { GITLAB_CLIENT_SECRET: 'gitlab-client-secret' }]) {
        yield* Effect.promise(() =>
          expect(loadConfig({ ...baseConfig, ...half })).rejects.toThrow(
            'GITLAB_CLIENT_ID and GITLAB_CLIENT_SECRET must be configured together'
          )
        )
      }
    })
  )

  it.effect('reads GitLab OAuth values and an optional self-managed base URL', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() =>
        loadConfig({
          ...baseConfig,
          GITLAB_CLIENT_ID: ' gitlab-client-id ',
          GITLAB_CLIENT_SECRET: ' gitlab-client-secret ',
          GITLAB_BASE_URL: ' https://gitlab.example.com '
        })
      )

      expect(config.gitlabClientId).toBe('gitlab-client-id')
      expect(Redacted.value(config.gitlabClientSecret ?? Redacted.make(''))).toBe('gitlab-client-secret')
      expect(config.gitlabBaseUrl).toBe('https://gitlab.example.com')
      expect((yield* Effect.promise(() => loadConfig(baseConfig))).gitlabClientId).toBeUndefined()
    })
  )

  it.effect('uses the default CLI OAuth client ID when configured value is blank', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() =>
        loadConfig({
          ...baseConfig,
          KITMAN_CLI_OAUTH_CLIENT_ID: '   '
        })
      )

      expect(config.cliOauthClientId).toBe('kitman-cli')
    })
  )

  it.effect('trims configured CLI OAuth client ID', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() =>
        loadConfig({
          ...baseConfig,
          KITMAN_CLI_OAUTH_CLIENT_ID: '  custom-cli  '
        })
      )

      expect(config.cliOauthClientId).toBe('custom-cli')
    })
  )

  it.effect('trims configured credential encryption key', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() =>
        loadConfig({
          ...baseConfig,
          KITMAN_CREDENTIAL_ENCRYPTION_KEY: '  credential-encryption-key  '
        })
      )

      expect(Redacted.isRedacted(config.credentialEncryptionKey)).toBe(true)
      expect(config.credentialEncryptionKey ? Redacted.value(config.credentialEncryptionKey) : undefined).toBe(
        'credential-encryption-key'
      )
    })
  )

  it.effect('reads the GitHub App only when every value is set, restoring escaped key newlines', () =>
    Effect.gen(function* () {
      const app = {
        GITHUB_APP_SLUG: 'kitman-dev',
        GITHUB_APP_ID: '12345',
        GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nkey\\n-----END RSA PRIVATE KEY-----',
        GITHUB_APP_CLIENT_ID: 'Iv1.client',
        GITHUB_APP_CLIENT_SECRET: 'client-secret',
        GITHUB_APP_WEBHOOK_SECRET: 'webhook-secret'
      }

      const config = yield* Effect.promise(() => loadConfig({ ...baseConfig, ...app }))

      expect(config.githubApp).toMatchObject({ slug: 'kitman-dev', appId: '12345', clientId: 'Iv1.client' })
      expect(Redacted.value(config.githubApp?.privateKey ?? Redacted.make(''))).toBe(
        '-----BEGIN RSA PRIVATE KEY-----\nkey\n-----END RSA PRIVATE KEY-----'
      )
      expect((yield* Effect.promise(() => loadConfig(baseConfig))).githubApp).toBeUndefined()

      yield* Effect.promise(() =>
        expect(loadConfig({ ...baseConfig, ...app, GITHUB_APP_WEBHOOK_SECRET: ' ' })).rejects.toThrow(
          'GITHUB_APP_SLUG, GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET and GITHUB_APP_WEBHOOK_SECRET must be configured together'
        )
      )
    })
  )

  it.effect('defaults asset upload limits without requiring S3-compatible credentials', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() => loadConfig(baseConfig))

      expect(config.assetS3).toBeUndefined()
      expect(config.assetMaxBytes).toBe(104857600)
      expect(config.assetPresignSeconds).toBe(900)
    })
  )

  it.effect('requires S3-compatible asset credentials together when any asset storage field is configured', () =>
    Effect.asVoid(
      Effect.promise(() =>
        expect(
          loadConfig({
            ...baseConfig,
            KITMAN_ASSET_S3_BUCKET: 'kitman-assets'
          })
        ).rejects.toThrow(
          'KITMAN_ASSET_S3_ENDPOINT, KITMAN_ASSET_S3_BUCKET, KITMAN_ASSET_S3_ACCESS_KEY_ID, and KITMAN_ASSET_S3_SECRET_ACCESS_KEY must be configured together'
        )
      )
    )
  )

  it.effect('trims and redacts configured S3-compatible asset credentials', () =>
    Effect.gen(function* () {
      const config = yield* Effect.promise(() =>
        loadConfig({
          ...baseConfig,
          KITMAN_ASSET_S3_ENDPOINT: '  https://s3.example.com  ',
          KITMAN_ASSET_S3_BUCKET: '  kitman-assets  ',
          KITMAN_ASSET_S3_ACCESS_KEY_ID: '  access-key  ',
          KITMAN_ASSET_S3_SECRET_ACCESS_KEY: '  secret-key  ',
          KITMAN_ASSET_MAX_BYTES: '42',
          KITMAN_ASSET_PRESIGN_SECONDS: '60'
        })
      )

      expect(config.assetS3?.endpoint).toBe('https://s3.example.com')
      expect(config.assetS3?.bucket).toBe('kitman-assets')
      expect(Redacted.isRedacted(config.assetS3?.accessKeyId)).toBe(true)
      expect(Redacted.isRedacted(config.assetS3?.secretAccessKey)).toBe(true)
      expect(config.assetS3?.accessKeyId ? Redacted.value(config.assetS3.accessKeyId) : undefined).toBe('access-key')
      expect(config.assetS3?.secretAccessKey ? Redacted.value(config.assetS3.secretAccessKey) : undefined).toBe(
        'secret-key'
      )
      expect(config.assetMaxBytes).toBe(42)
      expect(config.assetPresignSeconds).toBe(60)
    })
  )
})

describe('AppConfig from the environment and a secrets directory', () => {
  const loadFrom = (options: { readonly rootPath: string; readonly env: Record<string, string> }) =>
    AppConfig.pipe(Effect.provide(AppConfigLive.pipe(Layer.provide(kitmanConfig(options)))))

  const secretsDirectory = (files: Record<string, string>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const directory = yield* fs.makeTempDirectoryScoped()

      for (const [key, value] of Object.entries(files)) yield* fs.writeFileString(`${directory}/${key}`, `${value}\n`)

      return directory
    })

  it.live('resolves a key that exists only as a file', () =>
    Effect.gen(function* () {
      const rootPath = yield* secretsDirectory({ POSTGRES_URL: 'postgres://from-file/kitman' })
      const { POSTGRES_URL: _, ...env } = baseConfig
      const config = yield* loadFrom({ rootPath, env })

      expect(Redacted.value(config.postgresUrl)).toBe('postgres://from-file/kitman')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('prefers the environment over a file', () =>
    Effect.gen(function* () {
      const rootPath = yield* secretsDirectory({ POSTGRES_URL: 'postgres://from-file/kitman' })
      const config = yield* loadFrom({ rootPath, env: baseConfig })

      expect(Redacted.value(config.postgresUrl)).toBe(baseConfig.POSTGRES_URL)
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('leaves optional keys absent without a secrets directory', () =>
    Effect.gen(function* () {
      const config = yield* loadFrom({ rootPath: '/nonexistent/kitman-secrets', env: baseConfig })

      expect(config.githubClientSecret).toBeUndefined()
      expect(config.credentialEncryptionKey).toBeUndefined()
    }).pipe(Effect.provide(BunServices.layer))
  )
})
