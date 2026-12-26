import type { PinnedHarnessId } from '@kitman/core'
import * as Context from 'effect/Context'
import type { EnvironmentPath } from './engine'
import type { PinnedArchive } from './pinned-archive'

export type HarnessArchive = PinnedArchive & {
  /** The Harness's program in the unpacked archive. */
  readonly program: string
}

export type HarnessVersion = {
  readonly version: string
  /** Its maker's Linux release archive for each architecture. */
  readonly archives: { readonly [Architecture in NodeJS.Architecture]?: HarnessArchive }
}

/** Its maker's documented way to keep a Harness from updating itself: variables, or the system's settings file. */
export type UpdatesOff =
  | { readonly env: Readonly<Record<string, string>> }
  | { readonly directory: EnvironmentPath; readonly file: string; readonly content: string }

export type HarnessRelease = {
  readonly name: string
  readonly updatesOff: UpdatesOff
  readonly current: HarnessVersion
  /** The one `kitman runner settings --harness-version <harness>=previous` goes back to. */
  readonly previous: HarnessVersion
}

export type HarnessReleasesValue = { readonly [Harness in PinnedHarnessId]: HarnessRelease }

/** Versions of a Harness by their number and the sha256 of their x64 and arm64 archives. */
const versionsOf =
  (archive: (version: string, architecture: 'x64' | 'arm64') => Omit<HarnessArchive, 'sha256'>) =>
  (version: string, x64: string, arm64: string): HarnessVersion => ({
    version,
    archives: {
      x64: { ...archive(version, 'x64'), sha256: x64 },
      arm64: { ...archive(version, 'arm64'), sha256: arm64 }
    }
  })

const claude = versionsOf((version, architecture) => ({
  url: `https://github.com/anthropics/claude-code/releases/download/v${version}/claude-linux-${architecture}.tar.gz`,
  program: 'claude'
}))

const codex = versionsOf((version, architecture) => {
  const program = `codex-${architecture === 'x64' ? 'x86_64' : 'aarch64'}-unknown-linux-musl`

  return {
    url: `https://github.com/openai/codex/releases/download/rust-v${version}/${program}.tar.gz`,
    program
  }
})

const pi = versionsOf((version, architecture) => ({
  url: `https://github.com/earendil-works/pi/releases/download/v${version}/pi-linux-${architecture}.tar.gz`,
  program: 'pi/pi'
}))

const opencode = versionsOf((version, architecture) => ({
  url: `https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-linux-${architecture}.tar.gz`,
  program: 'opencode'
}))

const antigravity = versionsOf((version, architecture) => ({
  url: `https://github.com/google-antigravity/antigravity-cli/releases/download/${version}/agy_cli_linux_${architecture}.tar.gz`,
  program: 'antigravity'
}))

/** The versions of each Harness Kitman runs in an Environment, each from its maker's own release page. */
export const pinnedHarnesses: HarnessReleasesValue = {
  claude: {
    name: 'Claude Code',
    // https://code.claude.com/docs/en/setup#disable-auto-updates
    updatesOff: { env: { DISABLE_UPDATES: '1' } },
    current: claude(
      '2.1.358',
      'cbf003942505c24e9974011e5b06e8228db7fda790ec46d0853a9ddddd59a476',
      '8c9d329420ad10ea5086dabec1edccaa18233c9fdcc76b61c575c499fcc23f97'
    ),
    previous: claude(
      '2.1.357',
      '347e947ec92a9dab9bc8eb950a999985c59fdd600b1abfb410c98ac7947c3cc1',
      '99b955a764bd45c11ab882bfb7f367b5075c4b248726dad13615a08e5aebf630'
    )
  },
  codex: {
    name: 'Codex',
    // https://developers.openai.com/codex/config-reference
    updatesOff: { directory: '/etc/codex', file: 'config.toml', content: 'check_for_update_on_startup = false\n' },
    current: codex(
      '0.180.0',
      '5e71d014a798f154f0bf569f7b3b580b6506ddc3981fadbe8c7947c9bb8ea008',
      '4ed8e88d543f90fb5d695303f739f3ec50a515cf1d8cf04f6c24e3d5c9b7409c'
    ),
    previous: codex(
      '0.179.0',
      '8b465d21c85547983e2b4c789f5c05075b746fcff7cd67455b65481c78c93e74',
      '822d7addc8c196cb61a6e34a6f5f95bbd8a60932c348784e70d6535582097a04'
    )
  },
  pi: {
    name: 'Pi',
    // https://github.com/earendil-works/pi/blob/v1.11.0/packages/coding-agent/docs/environment-variables.md
    updatesOff: { env: { PI_SKIP_VERSION_CHECK: '1' } },
    current: pi(
      '1.11.0',
      '347e2f9f2a33eca08b60587e227ea9262772bf1f344708a9b7fc31f7d2bcb6ba',
      'd13dfb0ea87bbac2b740b7a290e44aeded314aef8376a709cb01254528186ca9'
    ),
    previous: pi(
      '1.10.0',
      '9d3ab63c88f9974b74526b206592f50b2ef6e5858a5016d174a0234b28a6bd82',
      '8a481b3a167f8442813e2263b1f6025a99480ac39b1d02f841b4627a8b2aaaba'
    )
  },
  opencode: {
    name: 'OpenCode',
    // Its `update` setting is read only from a user's own settings.
    // https://github.com/anomalyco/opencode/blob/v2.6.7/packages/cli/src/services/updater.ts
    updatesOff: { env: { OPENCODE_DISABLE_AUTOUPDATE: '1' } },
    current: opencode(
      '2.6.7',
      '528ca8f31e1260ac12e3a1898227637fec5254fd0286f0b56dbe740b8ba87217',
      '0dfa90d9c80b232d017b6d14432306e47ed491eb9e99efdf2a8c2b4e261ee184'
    ),
    previous: opencode(
      '2.6.6',
      '66c939505a2f03124afbe472501be419ab12c41458563ae09932c8bc6aa5072e',
      '503b9673ef2d38ff0ac9253388b9eb51a239d7d11af2fc8388d9872e0a67bba2'
    )
  },
  antigravity: {
    name: 'Antigravity',
    // https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md
    updatesOff: { env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } },
    current: antigravity(
      '1.6.4',
      '67034c90fbd89a50bf474a1031c2aef8a4af9233ee9bab085a103636cd417ff0',
      'eeade1b2b4f13bb950c1eceea202ba3ed3476ddc09a356ee442c711293361564'
    ),
    previous: antigravity(
      '1.6.3',
      '1896de6a1430d1d3d2441dacba76750fa1c525186acb7bdba4fd1a17d727417d',
      '5706f8bdf8214035790e93fd4c334a330c139fe1b1812ec56eb41c0d322e6fac'
    )
  }
}

/** The Harness versions to fetch; tests substitute ones a local server holds. */
export const HarnessReleases = Context.Reference<HarnessReleasesValue>('kitman/agent-runtime/HarnessReleases', {
  defaultValue: () => pinnedHarnesses
})
