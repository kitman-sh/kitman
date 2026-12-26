import * as Schema from 'effect/Schema'

/** The system a repository's project needs, as its Repository Profile's `sandbox.platform` states it. */
export const ProjectPlatform = Schema.Literals(['linux', 'macos', 'windows'])

export type ProjectPlatform = (typeof ProjectPlatform)['Type']

export const projectPlatformNames: Record<ProjectPlatform, string> = {
  linux: 'Linux',
  macos: 'macOS',
  windows: 'Windows'
}

/** The platforms whose projects a Runner runs; one that reports none is from before Runners did, and runs Linux projects. */
export const projectPlatformsOf = (reported: {
  readonly projectPlatforms?: readonly ProjectPlatform[] | undefined
}): readonly ProjectPlatform[] => reported.projectPlatforms ?? ['linux']

export const windowsProjectRefusal =
  'The repository is a Windows project, as its kitman.config.ts says in `sandbox.platform`, and Kitman runs only Linux and macOS projects'

/** Why a Run cannot start in a repository Kitman holds as a Windows project, and how to go on once it is another. */
export const windowsRunRefusal = `${windowsProjectRefusal}. Once the file says another platform, add the repository to Kitman again.`

/** Why a Runner leaves alone the work of a project whose platform it learned only as it read the repository. */
export const platformNotRun = (platform: ProjectPlatform) =>
  platform === 'windows'
    ? `${windowsProjectRefusal}.`
    : `The repository is a ${projectPlatformNames[platform]} project, which this Runner does not run. Retry it: Kitman now offers it only to a Runner that does.`

/** What a macOS project's Run says of its isolation. */
export const macosIsolationNotice =
  'This is a macOS project, so its Steps and checks run in `srt` on a Mac, which is weaker isolation than a VM.'
