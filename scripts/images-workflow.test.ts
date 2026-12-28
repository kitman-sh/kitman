import { describe, expect, test } from 'bun:test'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'

const root = `${import.meta.dir}/..`

const Step = Schema.Struct({
  uses: Schema.optional(Schema.String),
  run: Schema.optional(Schema.String)
})

const Job = Schema.Struct({
  if: Schema.optional(Schema.String),
  needs: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  uses: Schema.optional(Schema.String),
  with: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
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

describe('the platform check', () => {
  const passed = {
    LINT: 'success',
    TYPECHECK: 'success',
    WEB_BUILD: 'success',
    SITE_BUILD: 'success',
    TEST_REST: 'success',
    TESTS: 'success',
    CHANGES: 'success',
    IMAGES_CHANGED: 'false',
    IMAGES: 'skipped'
  }

  const platform = (results: Partial<typeof passed>) => {
    const { jobs } = workflow('ci.yml')
    const runs = (jobs.platform?.steps ?? []).flatMap(step => step.run ?? [])

    return runs.every(
      run => Bun.spawnSync(['bash', '-e', '-c', run], { env: { ...passed, ...results, PATH: Bun.env.PATH } }).success
    )
  }

  test('waits for the images', () => {
    const { jobs } = workflow('ci.yml')

    expect(jobs.platform?.needs).toContain('changes')
    expect(jobs.platform?.needs).toContain('images')
  })

  test('passes without images when none were affected, and with them once they are built', () => {
    expect(platform({})).toBe(true)
    expect(platform({ IMAGES_CHANGED: 'true', IMAGES: 'success' })).toBe(true)
  })

  test.each([
    { IMAGES_CHANGED: 'true', IMAGES: 'failure' },
    { IMAGES_CHANGED: 'true', IMAGES: 'cancelled' },
    { IMAGES_CHANGED: 'true', IMAGES: 'skipped' },
    { CHANGES: 'failure', IMAGES_CHANGED: '' },
    { TESTS: 'failure' }
  ])('fails for %o', results => {
    expect(platform(results)).toBe(false)
  })
})
