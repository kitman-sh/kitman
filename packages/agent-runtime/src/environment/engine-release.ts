import * as Context from 'effect/Context'

export type EngineArchive = { readonly url: string; readonly sha256: string }

export type EngineReleaseValue = {
  readonly version: string
  /** The Linux release archive for each architecture the Engine runs on. */
  readonly archives: { readonly [Architecture in NodeJS.Architecture]?: EngineArchive }
}

const smolvmVersion = '1.45.0'

const smolvmArchive = (architecture: string, sha256: string): EngineArchive => ({
  url: `https://github.com/smol-machines/smolvm/releases/download/v${smolvmVersion}/smolvm-${smolvmVersion}-linux-${architecture}.tar.gz`,
  sha256
})

/** The one smolvm release Kitman runs as the Engine, from smolvm's own release page. */
export const pinnedEngine: EngineReleaseValue = {
  version: smolvmVersion,
  archives: {
    x64: smolvmArchive('x86_64', '60bd4643109cc05b4fd0dac786981dfaac569dbd435dd00103e46164b50ccce4'),
    arm64: smolvmArchive('arm64', '0ead8f9b567c4f066a8b775a79cee39ecafe03d405fbeadcf2224a5f9beef829')
  }
}

/** The Engine release to install; tests substitute one a local server holds. */
export const EngineRelease = Context.Reference<EngineReleaseValue>('kitman/agent-runtime/EngineRelease', {
  defaultValue: () => pinnedEngine
})
