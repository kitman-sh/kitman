import { describe, expect, it } from '@effect/vitest'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a cgroup name that is not UTF-8 needs a real file at a byte path
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- as above
import { join } from 'node:path'

import {
  affinityCores,
  cgroupCpuQuota,
  checkThreadBudget,
  cpuListSize,
  cpuQuota,
  effectiveCores,
  readAtBytePath,
  readBytes,
  runnerVerificationCap,
  threadBudget,
  threadBudgetEnvironment
} from './thread-budget'
import { runnerSliceName } from './runner-slice'

describe('threadBudget', () => {
  it('splits the cores evenly between the Runner’s slots', () => {
    expect(threadBudget(24, 8)).toBe(3)
    expect(threadBudget(25, 8)).toBe(3)
  })

  it('never gives an attempt fewer than two threads', () => {
    expect(threadBudget(4, 8)).toBe(2)
    expect(threadBudget(1, 1)).toBe(2)
  })

  it('sets each thread pool variable to the budget', () => {
    expect(threadBudgetEnvironment(3)).toEqual({
      GOMAXPROCS: '3',
      RAYON_NUM_THREADS: '3',
      UV_THREADPOOL_SIZE: '3',
      VITEST_MAX_WORKERS: '3'
    })
  })

  it('sets no variable without a budget, so tools size their own pools', () => {
    expect(threadBudgetEnvironment(undefined)).toEqual({})
  })

  it('caps Verifications at one per 3 effective cores with auto, and gives each check the cores split by that cap', () => {
    const unset = { concurrency: 16, verificationConcurrency: 'auto' as const }

    expect(runnerVerificationCap(unset, 24)).toBe(8)
    expect(checkThreadBudget(unset, 24)).toBe(3)
    expect(runnerVerificationCap(unset, 8)).toBe(3)
    expect(runnerVerificationCap(unset, 4)).toBe(2)
    expect(runnerVerificationCap(unset, 1)).toBe(1)
    expect(runnerVerificationCap(unset, effectiveCores(24, 4))).toBe(2)
    expect(runnerVerificationCap(unset, effectiveCores(24, 3.5))).toBe(2)
    expect(runnerVerificationCap({ ...unset, concurrency: 1 }, 24)).toBe(1)
  })

  it('keeps a verification concurrency a person set, and gives no budget when nothing is capped below the concurrency', () => {
    expect(runnerVerificationCap({ concurrency: 16, verificationConcurrency: 12 }, 24)).toBe(12)
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 2 }, 24)).toBe(12)
    expect(checkThreadBudget({ concurrency: 16, verificationConcurrency: 16 }, 24)).toBeUndefined()
    expect(checkThreadBudget({ concurrency: 4, verificationConcurrency: 32 }, 64)).toBeUndefined()
    expect(runnerVerificationCap({ concurrency: 40, verificationConcurrency: 32 }, 24)).toBe(32)
  })
})

describe('effectiveCores', () => {
  it('reads a cgroup CPU quota, and none for max or no file', () => {
    expect(cpuQuota('400000 100000\n')).toBe(4)
    expect(cpuQuota('150000 100000')).toBe(1.5)
    expect(cpuQuota('max 100000')).toBeUndefined()
    expect(cpuQuota(undefined)).toBeUndefined()
  })

  it('counts the CPUs an affinity list names, and those of the machine where the process reports none', () => {
    expect(cpuListSize('0-23')).toBe(24)
    expect(cpuListSize('0-3,8,10-11\n')).toBe(7)
    expect(affinityCores('Name:\tbun\nCpus_allowed:\tffffff\nCpus_allowed_list:\t0-23\n')).toBe(24)
    expect(affinityCores(undefined)).toBeGreaterThanOrEqual(1)
  })

  it('reads the lowest quota from the cgroup of the process up to the mount, so a host-namespace container counts', () => {
    const files = (quotas: Record<string, string>) => (file: string) => quotas[file]

    const docker = '0::/system.slice/docker-abc.scope\n'

    expect(
      cgroupCpuQuota(docker, files({ '/sys/fs/cgroup/system.slice/docker-abc.scope/cpu.max': '400000 100000\n' }))
    ).toBe(4)
    expect(
      cgroupCpuQuota(
        docker,
        files({
          '/sys/fs/cgroup/system.slice/docker-abc.scope/cpu.max': 'max 100000',
          '/sys/fs/cgroup/system.slice/cpu.max': '350000 100000',
          '/sys/fs/cgroup/cpu.max': 'max 100000'
        })
      )
    ).toBe(3.5)
    expect(cgroupCpuQuota('0::/\n', files({ '/sys/fs/cgroup/cpu.max': '200000 100000' }))).toBe(2)

    // A CPU limit a person set on the Runner's slice, above its service.
    const user = 'user.slice/user-1000.slice/user@1000.service'
    const slice = runnerSliceName('runner-1')

    expect(
      cgroupCpuQuota(
        `0::/${user}/${slice}/kitman-runner-runner-1.service\n`,
        files({
          [`/sys/fs/cgroup/${user}/${slice}/kitman-runner-runner-1.service/cpu.max`]: 'max 100000',
          [`/sys/fs/cgroup/${user}/${slice}/cpu.max`]: '600000 100000'
        })
      )
    ).toBe(6)
    expect(cgroupCpuQuota(docker, files({}))).toBeUndefined()
    expect(cgroupCpuQuota(undefined, files({ '/sys/fs/cgroup/cpu.max': '200000 100000' }))).toBe(2)
  })

  it('reads a cgroup whose name has consecutive dots or a space, and only the root quota above the namespace', () => {
    const files = (quotas: Record<string, string>) => (file: string) => quotas[file]

    expect(
      cgroupCpuQuota('0::/runner..scope\n', files({ '/sys/fs/cgroup/runner..scope/cpu.max': '400000 100000' }))
    ).toBe(4)
    expect(
      cgroupCpuQuota('0::/my runner.scope\n', files({ '/sys/fs/cgroup/my runner.scope/cpu.max': '400000 100000' }))
    ).toBe(4)
    expect(
      cgroupCpuQuota(
        '0::/../outside.scope\n',
        files({ '/sys/fs/cgroup/cpu.max': '200000 100000', '/sys/fs/cgroup/outside.scope/cpu.max': '100000 100000' })
      )
    ).toBe(2)
  })

  it('splits /proc files only at line feeds, so a carriage return or line separator in a cgroup name stays in its path', () => {
    const files = (quotas: Record<string, string>) => (file: string) => quotas[file]

    for (const name of ['runner\r.scope', 'runner\u2028.scope', 'runner\u2029.scope', 'runner\u0085.scope'])
      expect(
        cgroupCpuQuota(
          `1:name=systemd:/other\n0::/${name}\n`,
          files({ [`/sys/fs/cgroup/${name}/cpu.max`]: '400000 100000', '/sys/fs/cgroup/cpu.max': 'max 100000' })
        )
      ).toBe(4)

    expect(cgroupCpuQuota('0::/runner\r0::/\n', files({ '/sys/fs/cgroup/cpu.max': '200000 100000' }))).toBe(2)
    expect(affinityCores('Name:\tx\rCpus_allowed_list:\t0\nCpus_allowed_list:\t0-23\n')).toBe(24)
  })

  it('reads the quota of a cgroup whose name is not UTF-8', () => {
    const root = mkdtempSync(join(tmpdir(), 'cgroup-'))
    const name = Buffer.from([0x72, 0xff, 0x2e, 0x73])
    const cgroup = Buffer.concat([Buffer.from(`${root}/`), name])

    try {
      mkdirSync(cgroup)
      writeFileSync(Buffer.concat([cgroup, Buffer.from('/cpu.max')]), '400000 100000\n')
      writeFileSync(join(root, 'proc-cgroup'), Buffer.concat([Buffer.from('0::/'), name, Buffer.from('\n')]))

      expect(
        cgroupCpuQuota(readBytes(join(root, 'proc-cgroup')), file =>
          readAtBytePath(file.replace('/sys/fs/cgroup', root))
        )
      ).toBe(4)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('lowers the cores the affinity allows to the cgroup quota, keeping a fraction of a CPU', () => {
    expect(effectiveCores(64, 4)).toBe(4)
    expect(effectiveCores(24, 3.5)).toBe(3.5)
    expect(effectiveCores(8, 16)).toBe(8)
    expect(effectiveCores(24, undefined)).toBe(24)
  })
})
