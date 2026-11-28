import { describe, expect, it } from '@effect/vitest'
import { runnerPackage, RunnerPackageTargets } from './runner-package'

describe('runner release packages', () => {
  it('builds the runner for Linux and macOS on both CPUs', () => {
    expect(RunnerPackageTargets.map(target => runnerPackage(target, '1.2.3'))).toEqual([
      { bunTarget: 'bun-linux-x64', name: 'kitman-runner-1.2.3-linux-amd64' },
      { bunTarget: 'bun-linux-arm64', name: 'kitman-runner-1.2.3-linux-arm64' },
      { bunTarget: 'bun-darwin-x64', name: 'kitman-runner-1.2.3-darwin-amd64' },
      { bunTarget: 'bun-darwin-arm64', name: 'kitman-runner-1.2.3-darwin-arm64' }
    ])
  })
})
