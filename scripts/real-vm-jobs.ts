// Which jobs CI starts VMs in, from the changed files on standard input, one a line:
//   git diff --name-only --no-renames <base> | bun scripts/real-vm-jobs.ts [--all | --pull-request]
// Prints them as a JSON array, empty when the change touches nothing they cover. With --all, as when CI cannot tell what
// changed, each one runs. With --pull-request it prints them only for a change to the tests themselves or the workflow.
// It imports only what needs no installed package: CI runs it before it installs any.
import { realVmTests } from '../apps/cli/real-vm-tests'
import { reachedFrom } from './real-vm-reach'

/** Their times need a machine without another file's VMs, so each runs alone. */
export const measuringFiles = ['measurements', 'snapshot-starts']

/**
 * The jobs that run the real-VM test files on GitHub, each as two or three commands of files, by the name after
 * `environments-`. A command runs two files at a time and ends within 2 minutes there. Commands share a job, since it
 * takes as long again to prepare one, and only 20 jobs of all pull requests run at once. A file that saves a snapshot
 * leaves it for the next command of its job, which starts from it.
 *
 * A new file needs no entry: `realVmJobs` gives it a command of its own. So two changes that each add one do not edit the
 * same lines. An entry is for a file that must run with, before or apart from another, or that is short enough to share.
 */
const arranged: readonly (readonly string[])[] = [
  ['snapshots', 'snapshot-starts', 'secrets'],
  ['certificate-snapshot', 'certificate-snapshot-starts', 'check-pipeline-container'],
  ['check-restarts check-engine-restart', 'check-endings check-containers'],
  ['measurements', 'checks', 'project-image-builds'],
  ['lint', 'harness-agents certificate-project-image'],
  ['project-types', 'engine-machine engine-service-apart', 'programs'],
  ['engine certificate', 'image project-image-lacks', 'image-pushes'],
  ['lint-in-srt project-image-refusals', 'cpu-shares terminals engine-service check-pushes'],
  ['mediated-machines project-images harnesses', 'docker-builds', 'egress refused-host'],
  ['agent-steps agent-isolation', 'agent-endings', 'agent-checkouts']
]

/** The steps the workflow has for a job's commands. */
export const commandsPerJob = 3

/**
 * The jobs for the files `names`, by the name after `environments-`: those of `arranged` that are there, then each other
 * file as a command of its own, in the first job with a step left and after those in jobs of their own.
 */
export const realVmJobsOf = (names: readonly string[]): readonly (readonly string[])[] => {
  const left = new Set(names)

  const jobs = arranged.flatMap(commands => {
    const there = commands.flatMap(command => {
      const files = command.split(' ').filter(name => left.delete(name))

      return files.length === 0 ? [] : [files.join(' ')]
    })

    return there.length === 0 ? [] : [there]
  })

  for (const name of [...left].toSorted()) {
    const open = jobs.find(commands => commands.length < commandsPerJob)

    if (open === undefined) jobs.push([name])
    else open.push(name)
  }

  return jobs
}

const root = import.meta.dir.slice(0, -'/scripts'.length)

const testFiles = [...new Bun.Glob(`apps/cli/${realVmTests}`).scanSync(root)]

export const realVmJobs = realVmJobsOf(
  testFiles.map(file => file.slice('apps/cli/src/environments-'.length, -'.test.ts'.length))
)

export const realVmTestFile = (name: string) => `apps/cli/src/environments-${name}.test.ts`

/**
 * What the real-VM tests cover that no import from them shows. The rest is what they reach, as `reachedFrom` finds it, so
 * a new module needs no entry.
 */
const alsoCovered = [
  'apps/cli/{real-vm-tests,vitest.config}.ts',
  'apps/cli/src/{keep-engine-archive,share-images}.ts',
  'apps/cli/src/*.test-global-setup.ts',
  'packages/agent-runtime/src/{egress,environment}/*',
  // Only the files that bring the whole Runner together name these, and `reachedFrom` does not follow those. Add one here
  // when a real-VM test is about it.
  'packages/agent-runtime/src/{agent-step-attempt,docker-home,harness-adapters,harness-sessions,transcript-journal,transcript-relay}.ts',
  'packages/agent-runtime/src/{catch-up,conflict-resolution,merged-change}.ts',
  'packages/agent-runtime/src/image-push.ts',
  'packages/agent-runtime/src/package-cache.ts',
  'packages/agent-runtime/src/step-secrets.ts',
  'docker/environment/*',
  'docs/research/environments/project-types/*.json',
  'scripts/{real-vm-jobs,real-vm-reach,test-environments}.ts',
  '.github/workflows/ci.yml'
].map(glob => new Bun.Glob(glob))

/**
 * What starts the jobs on a pull request already. The merge queue starts them for all the tests cover, which about
 * half of the merges touch, and 20 jobs of all pull requests run at once.
 */
const onPullRequests = [`apps/cli/${realVmTests}`, '.github/workflows/ci.yml'].map(glob => new Bun.Glob(glob))

/** The files of `changed` that the real-VM tests cover. */
export const coveredByRealVmTests = (changed: readonly string[]) => {
  const reached = reachedFrom(testFiles)

  // A test file that is gone is no longer among them.
  return changed.filter(file => reached.has(file) || [...alsoCovered, ...onPullRequests].some(glob => glob.match(file)))
}

/** The jobs a change to `changed` needs; all of them when `changed` is undefined. */
export const realVmJobsFor = (changed: readonly string[] | undefined) =>
  changed === undefined || coveredByRealVmTests(changed).length > 0 ? realVmJobs : []

if (import.meta.main) {
  const mode = process.argv[2]
  const changed = mode === '--all' ? undefined : (await Bun.stdin.text()).split('\n')

  const counted =
    mode === '--pull-request' ? changed?.filter(file => onPullRequests.some(glob => glob.match(file))) : changed

  process.stdout.write(`${JSON.stringify(realVmJobsFor(counted))}\n`)
}
