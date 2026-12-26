import {
  defaultCheckTestFailureLimits,
  defaultRunFileLimits,
  defaultRunFileSearchLimits,
  feedbackIntakeUrlConfig,
  type CheckTestFailureLimits,
  type RunFileSearchLimits
} from '@kitman/application'
import { DefaultKitmanHosting, KitmanHosting } from '@kitman/core'
import { webOrigin } from '@kitman/core/web-address'
import { InternalError } from '../http-error'
import { exampleSecretInUse } from './example-secrets'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'

export interface AppConfigValue {
  readonly postgresUrl: Redacted.Redacted<string>
  readonly betterAuthSecret: Redacted.Redacted<string>
  readonly betterAuthUrl: string
  /** The web app's public address, with the path it is served at when that is not the root. */
  readonly webAppUrl?: string
  readonly githubClientId?: string
  readonly githubClientSecret?: Redacted.Redacted<string>
  readonly gitlabClientId?: string
  readonly gitlabClientSecret?: Redacted.Redacted<string>
  readonly gitlabBaseUrl?: string
  readonly cliOauthClientId: string
  readonly corsOrigins: readonly string[]
  readonly port: number
  readonly hosting?: KitmanHosting
  /** Kitman's own Workspace and Team that file every Kitman Feedback as a Task; absent, sending is refused. */
  readonly feedback?: { readonly workspaceId: string; readonly teamId: string }
  /** Where a control plane without `feedback` forwards its Feedback; absent, forwarding is off. */
  readonly feedbackIntakeUrl?: string
  /** The public intake's requests per hour per source address; absent (auto), no per-address limit. */
  readonly feedbackIntakeRateLimit?: number
  readonly authCookieDomain?: string
  /** The header our proxy puts the client's address in; absent, the last `X-Forwarded-For` hop. */
  readonly clientAddressHeader?: string
  /** Whether anyone may make an account with an email address and a password; off unless `true`. */
  readonly passwordSignUp?: boolean
  readonly credentialEncryptionKey?: Redacted.Redacted<string>
  readonly assetS3?: {
    readonly endpoint: string
    /** Where Kitman itself calls the store; presigned URLs keep naming `endpoint`. */
    readonly internalEndpoint?: string
    readonly bucket: string
    readonly accessKeyId: Redacted.Redacted<string>
    readonly secretAccessKey: Redacted.Redacted<string>
  }
  readonly assetMaxBytes?: number
  readonly assetPresignSeconds?: number
  readonly assetLocalDir?: string
  /** Bytes each Workspace may store: Run Files, Task assets and checkpoint sessions together. Unset, no quota. */
  readonly storageQuotaBytes?: number
  readonly runFileMaxBytes?: number
  readonly runFileMaxPerRun?: number
  /** What one Run File search request may spend: matches per page, content bytes read, time matching, line bytes held. */
  readonly runFileSearch?: RunFileSearchLimits
  /** What one test failure query may read: failed check results, JUnit bytes per report and in all; recent Runs per test. */
  readonly runFileTestFailures?: CheckTestFailureLimits
  readonly runnerBinariesDir?: string
  /** Whether `/openapi` is mounted; disabled by default in `NODE_ENV=production` unless `KITMAN_ENABLE_OPENAPI=true`. */
  readonly enableOpenApi?: boolean
  /** Optional bearer token protecting `/v1/metrics`; when unset, `/v1/metrics` stays unauthenticated. */
  readonly metricsToken?: Redacted.Redacted<string>
  /** The release and commit the image was built from, which its build bakes in; absent outside an image. */
  readonly build?: { readonly version?: string; readonly commit?: string }
  /** The deployment's own GitHub App, which connects GitHub.com in one click. */
  readonly githubApp?: {
    readonly slug: string
    readonly appId: string
    readonly privateKey: Redacted.Redacted<string>
    readonly clientId: string
    readonly clientSecret: Redacted.Redacted<string>
    readonly webhookSecret: Redacted.Redacted<string>
  }
}

/** The origins whose pages act for the person signed in there: the web app's, the API's own, and those CORS lets in. */
export const ownOrigins = (config: Pick<AppConfigValue, 'betterAuthUrl' | 'webAppUrl' | 'corsOrigins'>) =>
  new Set([config.betterAuthUrl, config.webAppUrl ?? config.betterAuthUrl, ...config.corsOrigins].map(webOrigin))

export class AppConfig extends Context.Service<AppConfig, AppConfigValue>()('AppConfig') {}

export const AppConfigLive = Layer.effect(AppConfig)(
  Effect.gen(function* () {
    const postgresUrl = yield* Config.Redacted('POSTGRES_URL')
    const betterAuthSecret = yield* Config.Redacted('BETTER_AUTH_SECRET')
    const betterAuthUrl = yield* Config.String('BETTER_AUTH_URL')
    const webAppUrl = yield* Config.String('KITMAN_WEB_URL').pipe(Config.withDefault('http://localhost:3010'))
    const githubClientId = yield* Config.String('GITHUB_CLIENT_ID').pipe(Config.option)
    const githubClientSecret = yield* Config.Redacted('GITHUB_CLIENT_SECRET').pipe(Config.option)
    const gitlabClientId = yield* Config.String('GITLAB_CLIENT_ID').pipe(Config.withDefault(''))
    const gitlabClientSecret = yield* Config.String('GITLAB_CLIENT_SECRET').pipe(Config.withDefault(''))
    const gitlabBaseUrl = yield* Config.String('GITLAB_BASE_URL').pipe(Config.withDefault(''))
    const cliOauthClientId = yield* Config.String('KITMAN_CLI_OAUTH_CLIENT_ID').pipe(Config.withDefault('kitman-cli'))
    const credentialEncryptionKey = yield* Config.Redacted('KITMAN_CREDENTIAL_ENCRYPTION_KEY').pipe(Config.option)
    const secretKeyring = yield* Config.Redacted('KITMAN_SECRET_KEYRING').pipe(Config.withDefault(Redacted.make('')))
    const assetS3Endpoint = yield* Config.String('KITMAN_ASSET_S3_ENDPOINT').pipe(Config.option)
    const assetS3InternalEndpoint = yield* Config.String('KITMAN_ASSET_S3_INTERNAL_ENDPOINT').pipe(Config.option)
    const assetS3Bucket = yield* Config.String('KITMAN_ASSET_S3_BUCKET').pipe(Config.option)
    const assetS3AccessKeyId = yield* Config.Redacted('KITMAN_ASSET_S3_ACCESS_KEY_ID').pipe(Config.option)
    const assetS3SecretAccessKey = yield* Config.Redacted('KITMAN_ASSET_S3_SECRET_ACCESS_KEY').pipe(Config.option)
    const assetMaxBytes = yield* Config.Int('KITMAN_ASSET_MAX_BYTES').pipe(Config.withDefault(104857600))
    const assetPresignSeconds = yield* Config.Int('KITMAN_ASSET_PRESIGN_SECONDS').pipe(Config.withDefault(900))
    const assetLocalDir = yield* Config.String('KITMAN_ASSET_LOCAL_DIR').pipe(Config.option)
    const runnerBinariesDir = yield* Config.String('KITMAN_RUNNER_BINARIES_DIR').pipe(Config.withDefault(''))
    const nodeEnv = yield* Config.String('NODE_ENV').pipe(Config.withDefault(''))
    const enableOpenApiRaw = yield* Config.String('KITMAN_ENABLE_OPENAPI').pipe(Config.withDefault(''))
    const metricsToken = yield* Config.Redacted('KITMAN_METRICS_TOKEN').pipe(Config.option)
    const buildVersion = yield* Config.String('KITMAN_VERSION').pipe(Config.withDefault(''))
    const buildCommit = yield* Config.String('KITMAN_COMMIT').pipe(Config.withDefault(''))

    const storageQuotaBytes = Option.getOrUndefined(yield* Config.Int('KITMAN_STORAGE_QUOTA_BYTES').pipe(Config.option))

    const runFileMaxBytes = yield* Config.Int('KITMAN_RUN_FILE_MAX_BYTES').pipe(
      Config.withDefault(defaultRunFileLimits.maxFileBytes)
    )

    const runFileMaxPerRun = yield* Config.Int('KITMAN_RUN_FILE_MAX_PER_RUN').pipe(
      Config.withDefault(defaultRunFileLimits.maxFilesPerRun)
    )

    const runFileSearchPageSize = yield* Config.Int('KITMAN_RUN_FILE_SEARCH_PAGE_SIZE').pipe(
      Config.withDefault(defaultRunFileSearchLimits.pageSize)
    )

    const runFileSearchMaxPageSize = yield* Config.Int('KITMAN_RUN_FILE_SEARCH_MAX_PAGE_SIZE').pipe(
      Config.withDefault(defaultRunFileSearchLimits.maxPageSize)
    )

    const runFileSearchLineBytes = yield* Config.Int('KITMAN_RUN_FILE_SEARCH_LINE_BYTES').pipe(
      Config.withDefault(defaultRunFileSearchLimits.lineBytes)
    )

    const runFileSearchScanBytes = yield* Config.Int('KITMAN_RUN_FILE_SEARCH_SCAN_BYTES').pipe(
      Config.withDefault(defaultRunFileSearchLimits.scanBytes)
    )

    const runFileSearchScanMillis = yield* Config.Int('KITMAN_RUN_FILE_SEARCH_SCAN_MILLIS').pipe(
      Config.withDefault(defaultRunFileSearchLimits.scanMillis)
    )

    const testFailuresMaxResults = yield* Config.Int('KITMAN_RUN_FILE_TEST_FAILURES_MAX_RESULTS').pipe(
      Config.withDefault(defaultCheckTestFailureLimits.maxResults)
    )

    const testFailuresReportBytes = yield* Config.Int('KITMAN_RUN_FILE_TEST_FAILURES_REPORT_BYTES').pipe(
      Config.withDefault(defaultCheckTestFailureLimits.reportBytes)
    )

    const testFailuresReadBytes = yield* Config.Int('KITMAN_RUN_FILE_TEST_FAILURES_READ_BYTES').pipe(
      Config.withDefault(defaultCheckTestFailureLimits.readBytes)
    )

    const testFailuresReadMillis = yield* Config.Int('KITMAN_RUN_FILE_TEST_FAILURES_READ_MILLIS').pipe(
      Config.withDefault(defaultCheckTestFailureLimits.readMillis)
    )

    const testFailuresRecent = yield* Config.Int('KITMAN_RUN_FILE_TEST_FAILURES_RECENT').pipe(
      Config.withDefault(defaultCheckTestFailureLimits.recentSamples)
    )

    const corsOriginsRaw = yield* Config.String('CORS_ORIGINS').pipe(Config.withDefault(''))
    const port = yield* Config.Int('KITMAN_API_PORT').pipe(Config.withDefault(3000))
    const hosting = yield* Config.String('KITMAN_HOSTING').pipe(Config.withDefault(DefaultKitmanHosting))

    const feedbackWorkspaceId = (yield* Config.String('KITMAN_FEEDBACK_WORKSPACE_ID').pipe(
      Config.withDefault('')
    )).trim()

    const feedbackTeamId = (yield* Config.String('KITMAN_FEEDBACK_TEAM_ID').pipe(Config.withDefault(''))).trim()

    const feedbackIntakeUrl = yield* feedbackIntakeUrlConfig

    const feedbackIntakeRateLimit = (yield* Config.String('KITMAN_FEEDBACK_INTAKE_RATE_LIMIT').pipe(
      Config.withDefault('auto')
    )).trim()

    const authCookieDomain = yield* Config.String('KITMAN_AUTH_COOKIE_DOMAIN').pipe(Config.withDefault(''))
    const passwordSignUp = yield* Config.String('KITMAN_ENABLE_PASSWORD_SIGN_UP').pipe(Config.withDefault(''))
    const clientAddressHeader = yield* Config.String('KITMAN_CLIENT_ADDRESS_HEADER').pipe(Config.withDefault(''))

    const githubAppKeys = [
      'GITHUB_APP_SLUG',
      'GITHUB_APP_ID',
      'GITHUB_APP_PRIVATE_KEY',
      'GITHUB_APP_CLIENT_ID',
      'GITHUB_APP_CLIENT_SECRET',
      'GITHUB_APP_WEBHOOK_SECRET'
    ] as const

    const [
      githubAppSlug,
      githubAppId,
      githubAppPrivateKey,
      githubAppClientId,
      githubAppClientSecret,
      githubAppWebhookSecret
    ] = yield* Effect.forEach(githubAppKeys, key =>
      Config.String(key).pipe(
        Config.withDefault(''),
        Config.map(value => value.trim())
      )
    )

    const trimmedGithubClientId = Option.match(githubClientId, {
      onNone: () => undefined,
      onSome: value => value.trim() || undefined
    })

    const trimmedGithubClientSecret = Option.match(githubClientSecret, {
      onNone: () => undefined,
      onSome: value => {
        const trimmed = Redacted.value(value).trim()

        return trimmed ? Redacted.make(trimmed) : undefined
      }
    })

    const hasGithubClientId = trimmedGithubClientId !== undefined
    const hasGithubClientSecret = trimmedGithubClientSecret !== undefined

    const trimmedCredentialEncryptionKey = Option.match(credentialEncryptionKey, {
      onNone: () => undefined,
      onSome: value => {
        const trimmed = Redacted.value(value).trim()

        return trimmed ? Redacted.make(trimmed) : undefined
      }
    })

    const trimmedAssetS3Endpoint = Option.match(assetS3Endpoint, {
      onNone: () => undefined,
      onSome: value => value.trim() || undefined
    })

    const trimmedAssetS3Bucket = Option.match(assetS3Bucket, {
      onNone: () => undefined,
      onSome: value => value.trim() || undefined
    })

    const trimmedAssetS3AccessKeyId = Option.match(assetS3AccessKeyId, {
      onNone: () => undefined,
      onSome: value => {
        const trimmed = Redacted.value(value).trim()

        return trimmed ? Redacted.make(trimmed) : undefined
      }
    })

    const trimmedAssetS3SecretAccessKey = Option.match(assetS3SecretAccessKey, {
      onNone: () => undefined,
      onSome: value => {
        const trimmed = Redacted.value(value).trim()

        return trimmed ? Redacted.make(trimmed) : undefined
      }
    })

    // Better Auth signs with a public default when it gets no secret.
    if (Redacted.value(betterAuthSecret).trim() === '') {
      return yield* new InternalError({
        message: 'BETTER_AUTH_SECRET is empty. Make one with: openssl rand -base64 32'
      })
    }

    const exampleSecret = exampleSecretInUse({
      betterAuthUrl,
      webAppUrl: webAppUrl.trim() || 'http://localhost:3010',
      betterAuthSecret: Redacted.value(betterAuthSecret),
      credentialEncryptionKey: Option.match(credentialEncryptionKey, { onNone: () => '', onSome: Redacted.value }),
      secretKeyring: Redacted.value(secretKeyring)
    })

    if (exampleSecret !== undefined) return yield* exampleSecret

    if (hasGithubClientId !== hasGithubClientSecret) {
      return yield* new InternalError({
        message: 'GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET must be configured together'
      })
    }

    if (Boolean(gitlabClientId.trim()) !== Boolean(gitlabClientSecret.trim())) {
      return yield* new InternalError({
        message: 'GITLAB_CLIENT_ID and GITLAB_CLIENT_SECRET must be configured together'
      })
    }

    const trimmedMetricsToken = Option.match(metricsToken, {
      onNone: () => undefined,
      onSome: value => {
        const trimmed = Redacted.value(value).trim()

        return trimmed ? Redacted.make(trimmed) : undefined
      }
    })

    const enableOpenApi = nodeEnv.trim() === 'production' ? enableOpenApiRaw.trim() === 'true' : true

    const hasAnyAssetS3Config =
      trimmedAssetS3Endpoint !== undefined ||
      trimmedAssetS3Bucket !== undefined ||
      trimmedAssetS3AccessKeyId !== undefined ||
      trimmedAssetS3SecretAccessKey !== undefined

    const hasAllAssetS3Config =
      trimmedAssetS3Endpoint !== undefined &&
      trimmedAssetS3Bucket !== undefined &&
      trimmedAssetS3AccessKeyId !== undefined &&
      trimmedAssetS3SecretAccessKey !== undefined

    if (hasAnyAssetS3Config && !hasAllAssetS3Config) {
      return yield* new InternalError({
        message:
          'KITMAN_ASSET_S3_ENDPOINT, KITMAN_ASSET_S3_BUCKET, KITMAN_ASSET_S3_ACCESS_KEY_ID, and KITMAN_ASSET_S3_SECRET_ACCESS_KEY must be configured together'
      })
    }

    const githubApp =
      githubAppSlug &&
      githubAppId &&
      githubAppPrivateKey &&
      githubAppClientId &&
      githubAppClientSecret &&
      githubAppWebhookSecret
        ? {
            slug: githubAppSlug,
            appId: githubAppId,
            // Keys pasted into one-line env values keep their newlines escaped.
            privateKey: Redacted.make(githubAppPrivateKey.replaceAll('\\n', '\n')),
            clientId: githubAppClientId,
            clientSecret: Redacted.make(githubAppClientSecret),
            webhookSecret: Redacted.make(githubAppWebhookSecret)
          }
        : undefined

    if (
      githubApp === undefined &&
      [
        githubAppSlug,
        githubAppId,
        githubAppPrivateKey,
        githubAppClientId,
        githubAppClientSecret,
        githubAppWebhookSecret
      ].some(Boolean)
    )
      return yield* new InternalError({
        message: `${githubAppKeys.slice(0, -1).join(', ')} and ${githubAppKeys.at(-1)} must be configured together`
      })

    if (assetMaxBytes < 1) return yield* new InternalError({ message: 'KITMAN_ASSET_MAX_BYTES must be at least 1' })

    if (assetPresignSeconds < 1)
      return yield* new InternalError({ message: 'KITMAN_ASSET_PRESIGN_SECONDS must be at least 1' })

    if (storageQuotaBytes !== undefined && storageQuotaBytes < 0)
      return yield* new InternalError({ message: 'KITMAN_STORAGE_QUOTA_BYTES must not be negative' })

    if (runFileMaxBytes < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_MAX_BYTES must be at least 1' })

    if (Boolean(feedbackWorkspaceId) !== Boolean(feedbackTeamId))
      return yield* new InternalError({
        message: 'KITMAN_FEEDBACK_WORKSPACE_ID and KITMAN_FEEDBACK_TEAM_ID are set together'
      })

    if (feedbackIntakeRateLimit !== 'auto' && !/^[1-9]\d*$/.test(feedbackIntakeRateLimit))
      return yield* new InternalError({
        message: 'KITMAN_FEEDBACK_INTAKE_RATE_LIMIT must be auto or a whole number of requests per hour from 1'
      })

    if (!Schema.is(KitmanHosting)(hosting))
      return yield* new InternalError({ message: 'KITMAN_HOSTING must be cloud or self_hosted' })

    if (runFileMaxPerRun < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_MAX_PER_RUN must be at least 1' })

    if (runFileSearchPageSize < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_SEARCH_PAGE_SIZE must be at least 1' })

    if (runFileSearchMaxPageSize < runFileSearchPageSize)
      return yield* new InternalError({
        message: 'KITMAN_RUN_FILE_SEARCH_MAX_PAGE_SIZE must be at least KITMAN_RUN_FILE_SEARCH_PAGE_SIZE'
      })

    if (runFileSearchLineBytes < 4)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_SEARCH_LINE_BYTES must be at least 4' })

    if (runFileSearchScanBytes < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_SEARCH_SCAN_BYTES must be at least 1' })

    if (runFileSearchScanMillis < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_SEARCH_SCAN_MILLIS must be at least 1' })

    if (testFailuresMaxResults < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_TEST_FAILURES_MAX_RESULTS must be at least 1' })

    if (testFailuresReportBytes < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_TEST_FAILURES_REPORT_BYTES must be at least 1' })

    if (testFailuresReadBytes < testFailuresReportBytes)
      return yield* new InternalError({
        message: 'KITMAN_RUN_FILE_TEST_FAILURES_READ_BYTES must be at least KITMAN_RUN_FILE_TEST_FAILURES_REPORT_BYTES'
      })

    if (testFailuresReadMillis < 1)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_TEST_FAILURES_READ_MILLIS must be at least 1' })

    if (testFailuresRecent < 0)
      return yield* new InternalError({ message: 'KITMAN_RUN_FILE_TEST_FAILURES_RECENT must be at least 0' })

    return {
      postgresUrl,
      betterAuthSecret,
      betterAuthUrl,
      webAppUrl: webAppUrl.trim() || 'http://localhost:3010',
      ...(trimmedGithubClientId ? { githubClientId: trimmedGithubClientId } : undefined),
      ...(trimmedGithubClientSecret ? { githubClientSecret: trimmedGithubClientSecret } : undefined),
      ...(gitlabClientId.trim()
        ? { gitlabClientId: gitlabClientId.trim(), gitlabClientSecret: Redacted.make(gitlabClientSecret.trim()) }
        : undefined),
      ...(gitlabBaseUrl.trim() ? { gitlabBaseUrl: gitlabBaseUrl.trim() } : undefined),
      ...(trimmedCredentialEncryptionKey ? { credentialEncryptionKey: trimmedCredentialEncryptionKey } : undefined),
      ...(hasAllAssetS3Config
        ? {
            assetS3: {
              endpoint: trimmedAssetS3Endpoint,
              ...Option.match(assetS3InternalEndpoint, {
                onNone: () => ({}),
                onSome: value => (value.trim() ? { internalEndpoint: value.trim() } : {})
              }),
              bucket: trimmedAssetS3Bucket,
              accessKeyId: trimmedAssetS3AccessKeyId,
              secretAccessKey: trimmedAssetS3SecretAccessKey
            }
          }
        : undefined),
      ...Option.match(assetLocalDir, {
        onNone: () => ({}),
        onSome: value => {
          const trimmed = value.trim()

          return trimmed ? { assetLocalDir: trimmed } : {}
        }
      }),
      ...(runnerBinariesDir.trim() ? { runnerBinariesDir: runnerBinariesDir.trim() } : undefined),
      enableOpenApi,
      ...(trimmedMetricsToken ? { metricsToken: trimmedMetricsToken } : undefined),
      build: {
        ...(buildVersion.trim() ? { version: buildVersion.trim() } : undefined),
        ...(buildCommit.trim() ? { commit: buildCommit.trim() } : undefined)
      },
      cliOauthClientId: cliOauthClientId.trim() || 'kitman-cli',
      corsOrigins: corsOriginsRaw
        .split(',')
        .map(origin => webOrigin(origin.trim()))
        .filter(Boolean),
      port,
      hosting,
      ...(feedbackWorkspaceId ? { feedback: { workspaceId: feedbackWorkspaceId, teamId: feedbackTeamId } } : undefined),
      ...Option.match(feedbackIntakeUrl, { onNone: () => ({}), onSome: url => ({ feedbackIntakeUrl: url }) }),
      ...(feedbackIntakeRateLimit === 'auto'
        ? undefined
        : { feedbackIntakeRateLimit: Number(feedbackIntakeRateLimit) }),
      ...(authCookieDomain.trim() ? { authCookieDomain: authCookieDomain.trim() } : undefined),
      ...(clientAddressHeader.trim() ? { clientAddressHeader: clientAddressHeader.trim() } : undefined),
      passwordSignUp: passwordSignUp.trim() === 'true',
      ...(githubApp ? { githubApp } : undefined),
      assetMaxBytes,
      assetPresignSeconds,
      ...(storageQuotaBytes === undefined ? undefined : { storageQuotaBytes }),
      runFileMaxBytes,
      runFileMaxPerRun,
      runFileSearch: {
        pageSize: runFileSearchPageSize,
        maxPageSize: runFileSearchMaxPageSize,
        scanBytes: runFileSearchScanBytes,
        scanMillis: runFileSearchScanMillis,
        lineBytes: runFileSearchLineBytes
      },
      runFileTestFailures: {
        maxResults: testFailuresMaxResults,
        reportBytes: testFailuresReportBytes,
        readBytes: testFailuresReadBytes,
        readMillis: testFailuresReadMillis,
        recentSamples: testFailuresRecent
      }
    }
  })
)
