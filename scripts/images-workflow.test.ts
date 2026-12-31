import * as BunServices from '@effect/platform-bun/BunServices'
import * as RuntimeType from '@kitman/core/runtime-type'
import { describe, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'
import { commandsPerJob, realVmJobs } from './real-vm-jobs'
import { wholeRunShards } from './test-pull-request'

const root = `${import.meta.dir}/..`

const Step = Schema.Struct({
  if: Schema.optional(Schema.String),
  'continue-on-error': Schema.optional(Schema.Boolean),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  id: Schema.optional(Schema.String),
  uses: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String)
})

const Job = Schema.Struct({
  if: Schema.optional(Schema.String),
  needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  strategy: Schema.optional(Schema.Struct({ matrix: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) })),
  steps: Schema.optional(Schema.Array(Step))
})

const decodeWorkflow = Schema.decodeUnknownEffect(
  Schema.Struct({
    env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
    jobs: Schema.Record(Schema.String, Job)
  })
)

const textOf = (file: string) => {
  const read = Bun.spawnSync(['cat', `${root}/${file}`])

  expect(read.exitCode, read.stderr.toString()).toBe(0)

  return read.stdout.toString()
}

const workflow = (name: string) => Effect.runSync(decodeWorkflow(Bun.YAML.parse(textOf(`.github/workflows/${name}`))))

const releasedDockerfiles = [
  'apps/api/Dockerfile',
  'apps/worker/Dockerfile',
  'apps/web/Dockerfile',
  'apps/site/Dockerfile',
  'docker/environment/Dockerfile'
]

const affectsImages = (...changed: readonly string[]) => {
  const ran = Bun.spawnSync([`${root}/scripts/affects-images.sh`], {
    stdin: new TextEncoder().encode(changed.map(file => `${file}\n`).join(''))
  })

  expect(ran.exitCode, ran.stderr.toString()).toBe(0)

  return ran.stdout.toString().trim()
}

describe('scripts/affects-images.sh', () => {
  test.each([
    ...releasedDockerfiles,
    'docker/environment/mise.toml',
    '.dockerignore',
    '.github/workflows/images.yml',
    '.github/workflows/build-images.yml',
    'package.json',
    'bun.lock',
    'bunfig.toml',
    'tsconfig.base.json',
    'apps/site/package.json',
    'packages/db/package.json',
    'kits/software-engineering/package.json',
    'apps/api/scripts/build-kits.ts'
  ])('builds the images for a change to %s', file => {
    expect(affectsImages('README.md', file, 'docs/a.md')).toBe('true')
  })

  test('builds the images for a change to any script the workflow, its scripts or the Dockerfiles run', () => {
    const callers = [
      '.github/workflows/build-images.yml',
      'scripts/image-smoke.sh',
      'scripts/code-mode-smoke.ts',
      'apps/api/Dockerfile'
    ]

    const scripts = callers.map(textOf).flatMap(text =>
      text
        .split('\n')
        .filter(line => !/^\s*#/u.test(line))
        .flatMap(line => line.match(/(?<![\w/])scripts\/[\w-]+\.(?:sh|ts)/gu) ?? [])
    )

    expect(scripts).toContain('scripts/platform-images.sh')
    expect(scripts).toContain('scripts/pull-postgres.sh')
    expect(scripts).toContain('scripts/compile-kitman.ts')
    expect(scripts.filter(script => affectsImages(script) !== 'true')).toEqual([])
    expect(affectsImages('scripts/script.ts')).toBe('true')
  })

  test('builds nothing for changes the images are not built from', () => {
    expect(affectsImages()).toBe('false')
    expect(
      affectsImages(
        'README.md',
        'docs/agents/development.md',
        '.github/workflows/ci.yml',
        'apps/api/src/index.ts',
        'apps/cli/Dockerfile',
        'apps/desktop/Cargo.lock',
        'packages/loop-docs/package.json',
        'packages/core/test/fixture/package.json',
        'scripts/lint-code.ts',
        'old/bun.lock'
      )
    ).toBe('false')
  })
})

describe('the image workflow', () => {
  test('is the same for a check and a release, and only a release publishes', () => {
    const ci = workflow('ci.yml')
    const images = workflow('images.yml')
    const build = workflow('build-images.yml')

    expect(ci.jobs.images).toMatchObject({
      uses: './.github/workflows/build-images.yml',
      if: "needs.changes.outputs.images == 'true'",
      with: { release: false }
    })
    expect(images.jobs.images).toMatchObject({
      uses: './.github/workflows/build-images.yml',
      needs: 'released-from-master',
      with: { release: true, version: '${{ github.ref_name }}' }
    })
    expect(build.jobs.publish?.if).toContain('inputs.release && ')
  })

  test('goes on past the skipped environment-build when a release reuses the Environment image', () => {
    const { jobs } = workflow('build-images.yml')

    // GitHub skips every job after a skipped one, however far, unless its own condition calls a status function.
    for (const name of ['environment-manifest', 'runner-binaries', 'image-api', 'image-manifest', 'smoke', 'publish']) {
      const job = jobs[name]

      expect(job?.if, name).toMatch(/always\(\)|!cancelled\(\)/u)

      for (const need of [job?.needs ?? []].flat()) expect(job?.if, name).toContain(`needs.${need}.result == 'success'`)
    }
  })

  test('names every image through IMAGES, which keeps a check out of the released repositories', () => {
    const { env, jobs } = workflow('build-images.yml')

    expect(env?.IMAGES).toBe("${{ inputs.release && 'ghcr.io/kitman-sh' || 'ghcr.io/kitman-sh/ci' }}")

    const runs = Object.values(jobs).flatMap(job => (job.steps ?? []).flatMap(step => step.run ?? []))

    expect(runs.filter(run => run.includes('ghcr.io/'))).toEqual([])
  })

  // GitHub refuses the others at run time: the repository's settings allow GitHub's own actions and this one, by commit.
  test('every workflow uses only actions the repository allows', () => {
    const files = [...new Bun.Glob('.github/**/*.{yml,yaml}').scanSync({ cwd: root, dot: true })]
    const texts = files.map(textOf)

    const uses = texts.flatMap(text =>
      [...text.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gmu)].map(([, action = '']) => action)
    )

    expect(uses.length).toBeGreaterThan(0)
    expect(
      uses.filter(
        action => !/^(?:\.\/|(?:actions|github)\/[\w./-]+@[0-9a-f]{40}$|oven-sh\/setup-bun@[0-9a-f]{40}$)/u.test(action)
      )
    ).toEqual([])
  })
})

describe('the Kubernetes manifest of a Runner', () => {
  test('starts no pod by itself, and asks for no root, privilege, capability or host path', () => {
    const documents = textOf('deploy/kubernetes/kitman-runner.yaml')
      .split(/^---$/mu)
      .map(text => Bun.YAML.parse(text))

    const statefulSet = documents.find(
      document => RuntimeType.isObject(document) && 'kind' in document && document.kind === 'StatefulSet'
    )

    expect(statefulSet).toMatchObject({
      spec: {
        replicas: 0,
        updateStrategy: { type: 'OnDelete' },
        template: {
          spec: {
            securityContext: { runAsNonRoot: true, runAsUser: 1000, seccompProfile: { type: 'RuntimeDefault' } },
            containers: [
              {
                securityContext: {
                  allowPrivilegeEscalation: false,
                  readOnlyRootFilesystem: true,
                  capabilities: { drop: ['ALL'] }
                },
                resources: { limits: { 'devic.es/kvm': 1 } }
              }
            ]
          }
        },
        volumeClaimTemplates: [{ metadata: { name: 'home' } }]
      }
    })
    expect(textOf('deploy/kubernetes/kitman-runner.yaml')).not.toMatch(
      /hostPath|privileged|hostNetwork|hostPID|hostIPC/u
    )
  })
})

describe('the platform check', () => {
  const passed = {
    EVENT_NAME: 'merge_group',
    STATIC: 'success',
    TEST_REST: 'success',
    TESTS: 'success',
    TEST_SHARDS: '[]',
    AFFECTED_TESTS: 'skipped',
    CHANGES: 'success',
    IMAGES_CHANGED: 'false',
    IMAGES: 'skipped',
    VM_JOBS: '[]',
    ENVIRONMENTS: 'skipped'
  }

  const platform = (results: Partial<typeof passed>) => {
    const { jobs } = workflow('ci.yml')
    const runs = (jobs.platform?.steps ?? []).flatMap(step => step.run ?? [])

    return runs.every(
      run => Bun.spawnSync(['bash', '-e', '-c', run], { env: { ...passed, ...results, PATH: Bun.env.PATH } }).success
    )
  }

  test('starts no VMs for a change that touches nothing they cover, and all without a diff', () => {
    const decide = workflow('ci.yml').jobs.changes?.steps?.find(({ id }) => id === 'filter')?.run ?? ''

    const vmJobs = (base: string) => {
      const ran = Bun.spawnSync(['bash', '-c', decide], {
        cwd: root,
        env: {
          PATH: Bun.env.PATH,
          GITHUB_OUTPUT: '/dev/null',
          EVENT_NAME: 'merge_group',
          MERGE_BASE_SHA: base,
          MERGE_HEAD_SHA: 'HEAD'
        }
      })

      expect(ran.exitCode, ran.stderr.toString()).toBe(0)

      return /^vm-jobs=(.*)$/mu.exec(ran.stdout.toString())?.[1]
    }

    expect(vmJobs('HEAD')).toBe('[]')
    expect(vmJobs('no-such-commit')).toBe(JSON.stringify(realVmJobs))
  })

  test('asks for fewer jobs with real VMs on a pull request than in the merge queue', () => {
    const decide = workflow('ci.yml').jobs.changes?.steps?.find(({ id }) => id === 'filter')?.run ?? ''

    const asked = (event: string) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const directory = yield* fs.makeTempDirectoryScoped()

        // Stands in for git, whose diff is one file the tests cover that is no test of theirs.
        yield* fs.writeFileString(`${directory}/git`, '#!/bin/sh\necho apps/cli/src/runner-engine.ts\n', {
          mode: 0o755
        })

        const ran = Bun.spawnSync(['bash', '-c', decide], {
          cwd: root,
          env: {
            PATH: `${directory}:${Bun.env.PATH}`,
            GITHUB_OUTPUT: '/dev/null',
            EVENT_NAME: event,
            BASE_REF: 'master',
            MERGE_BASE_SHA: 'base',
            MERGE_HEAD_SHA: 'head'
          }
        })

        expect(ran.exitCode, ran.stderr.toString()).toBe(0)

        return /^vm-jobs=(.*)$/mu.exec(ran.stdout.toString())?.[1]
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer), Effect.runPromise)

    return Promise.all([asked('pull_request'), asked('merge_group')]).then(jobs =>
      expect(jobs).toEqual(['[]', JSON.stringify(realVmJobs)])
    )
  })

  test('waits for the images and the tests with real VMs', () => {
    const { jobs } = workflow('ci.yml')

    expect(jobs.platform?.needs).toContain('changes')
    expect(jobs.platform?.needs).toContain('images')
    expect(jobs.platform?.needs).toContain('environments')

    // A command the workflow has no step for would never run.
    const commands = jobs.environments?.steps?.filter(({ run }) => run?.includes('test:environments')) ?? []
    expect(commands.map(({ run }) => run)).toEqual(
      Array.from(
        { length: commandsPerJob },
        (_, index) => `bun run test:environments --job '\${{ matrix.files[${index}] }}'`
      )
    )

    // A job may have fewer commands than steps, and `--job ''` is refused.
    for (const [index, command] of commands.entries())
      if (index > 0) expect(command.if).toContain(`matrix.files[${index}]`)
  })

  test('fetches the Engine once for the jobs with real VMs, and goes on without it', () => {
    const { jobs } = workflow('ci.yml')
    const cached = (name: string) => jobs[name]?.steps?.find(step => step.uses?.startsWith('actions/cache'))
    const fetching = jobs.changes?.steps?.find(({ run }) => run === 'bun apps/cli/src/keep-engine-archive.ts')

    expect(cached('changes')?.with).toEqual(cached('environments')?.with ?? {})
    expect(fetching).toMatchObject({
      if: "steps.filter.outputs.vm-jobs != '[]' && steps.engine.outputs.cache-hit != 'true'",
      'continue-on-error': true
    })
  })

  test('passes without images when none were affected, and with them once they are built', () => {
    expect(platform({})).toBe(true)
    expect(platform({ IMAGES_CHANGED: 'true', IMAGES: 'success' })).toBe(true)
  })

  test('passes with the tests with real VMs once they passed', () => {
    expect(platform({ VM_JOBS: '[["engine","lint"]]', ENVIRONMENTS: 'success' })).toBe(true)
  })

  test('passes a pull request with the tests its change may affect, or without any when there are none', () => {
    const pullRequest = { EVENT_NAME: 'pull_request', TESTS: 'skipped' }

    expect(platform({ ...pullRequest, TEST_SHARDS: '[1,2]', AFFECTED_TESTS: 'success' })).toBe(true)
    expect(platform(pullRequest)).toBe(true)
    expect(platform({ ...pullRequest, TEST_SHARDS: '[1,2]' })).toBe(false)
    expect(platform({ ...pullRequest, TEST_SHARDS: '[1,2]', AFFECTED_TESTS: 'failure' })).toBe(false)
    expect(platform({ ...pullRequest, TEST_SHARDS: '' })).toBe(false)
  })

  test('has every test run in the merge queue, on as many shards as a pull request that may affect any', () => {
    const { jobs } = workflow('ci.yml')

    expect(jobs.tests?.if).toBe("github.event_name == 'merge_group'")
    expect(jobs.tests?.strategy?.matrix?.shard).toEqual(Array.from({ length: wholeRunShards }, (_, index) => index + 1))
    expect(jobs.tests?.steps?.at(-1)?.run).toBe(
      'bun run test:vitest --shard=${{ matrix.shard }}/${{ strategy.job-total }}'
    )
    expect(jobs.platform?.needs).toEqual(expect.arrayContaining(['static', 'test-rest', 'tests', 'affected-tests']))
  })

  test('has every static check run in either kind of run, also after one that failed', () => {
    const steps = workflow('ci.yml').jobs.static?.steps?.filter(({ run }) => run !== undefined) ?? []

    expect(steps.map(({ run }) => run)).toEqual([
      'bun scripts/verify-container-closure.ts',
      'bun run lint',
      'bun run typecheck',
      'bun --filter @kitman/web build',
      'bun run check:web-bundle-size',
      'bun --filter @kitman/site build'
    ])
    // The bundle's size means nothing without the build before it, nor anything without the set-up.
    expect(
      steps.map(
        step => /^\$\{\{ !cancelled\(\) && steps\.([\w-]+)\.outcome == 'success' \}\}$/u.exec(step.if ?? '')?.[1]
      )
    ).toEqual([undefined, 'set-up', 'set-up', 'set-up', 'web', 'set-up'])
  })

  test.each([
    { TESTS: 'skipped' },
    { TESTS: 'skipped', AFFECTED_TESTS: 'success', TEST_SHARDS: '[1]' },
    { STATIC: 'failure' },
    { TEST_REST: 'cancelled' },
    { IMAGES_CHANGED: 'true', IMAGES: 'failure' },
    { IMAGES_CHANGED: 'true', IMAGES: 'cancelled' },
    { IMAGES_CHANGED: 'true', IMAGES: 'skipped' },
    { CHANGES: 'failure', IMAGES_CHANGED: '' },
    { TESTS: 'failure' },
    { VM_JOBS: '[["engine","lint"]]', ENVIRONMENTS: 'failure' },
    { VM_JOBS: '[["engine","lint"]]', ENVIRONMENTS: 'skipped' },
    { VM_JOBS: '', ENVIRONMENTS: 'skipped' }
  ])('fails for %o', results => {
    expect(platform(results)).toBe(false)
  })
})
