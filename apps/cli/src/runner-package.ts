/** Every OS and CPU the runner is released for. */
export const RunnerPackageTargets = [
  { os: 'linux', architecture: 'amd64' },
  { os: 'linux', architecture: 'arm64' },
  { os: 'darwin', architecture: 'amd64' },
  { os: 'darwin', architecture: 'arm64' }
] as const

export type RunnerPackageTarget = (typeof RunnerPackageTargets)[number]

/** The Bun compile target for `target`, and the name of its package. */
export const runnerPackage = (target: RunnerPackageTarget, version: string) => ({
  bunTarget: `bun-${target.os}-${target.architecture === 'amd64' ? 'x64' : 'arm64'}`,
  name: `kitman-runner-${version}-${target.os}-${target.architecture}`
})
