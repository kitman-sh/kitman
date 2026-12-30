import * as Schema from 'effect/Schema'

/** A platform a repository's `build` command builds images for. */
export const BuildPlatform = Schema.Literals(['linux/amd64', 'linux/arm64'])

export type BuildPlatform = (typeof BuildPlatform)['Type']

/** A CPU architecture, as Docker names it. */
export const BuildArchitecture = Schema.Literals(['amd64', 'arm64'])

export type BuildArchitecture = (typeof BuildArchitecture)['Type']

const nativeArchitectures: Record<BuildPlatform, BuildArchitecture> = {
  'linux/amd64': 'amd64',
  'linux/arm64': 'arm64'
}

/** Where building a platform under emulation was found to work: docs/research/environments/arm64-images.md. */
const emulatingArchitectures: Record<BuildPlatform, readonly BuildArchitecture[]> = {
  'linux/amd64': [],
  'linux/arm64': ['amd64']
}

/** The architectures of the Runners that may build `platform`, its own first; `emulate` adds those that emulate it. */
export const architecturesBuilding = (platform: BuildPlatform, emulate: boolean): readonly BuildArchitecture[] => [
  nativeArchitectures[platform],
  ...(emulate ? emulatingArchitectures[platform] : [])
]

/** The platforms a Runner of `architecture` may build, with or without `emulate`. */
export const platformsBuiltOn = (architecture: BuildArchitecture, emulate: boolean): readonly BuildPlatform[] =>
  BuildPlatform.literals.filter(platform => architecturesBuilding(platform, emulate).includes(architecture))

/** The architecture `process.arch` names; undefined for one Kitman builds no images on. */
export const buildArchitectureOf = (arch: string): BuildArchitecture | undefined =>
  arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : undefined
