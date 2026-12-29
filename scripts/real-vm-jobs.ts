// Which jobs CI starts VMs in, from the changed files on standard input, one a line:
//   git diff --name-only --no-renames <base> | bun scripts/real-vm-jobs.ts [--all | --pull-request]
// Prints them as a JSON array, empty when the change touches nothing they cover. With --all, as when CI cannot tell what
// changed, each one runs. With --pull-request it prints them only for a change to the tests themselves or the workflow.
// It imports only what needs no installed package: CI runs it before it installs any.
import { realVmTests } from '../apps/cli/real-vm-tests'

/** Their times need a machine without another file's VMs, so each runs alone. */
export const measuringFiles = ['measurements', 'snapshot-starts']

/**
 * The jobs that run the real-VM test files on GitHub, each as two or three commands of files, by the name after
 * `environments-`. A command runs two files at a time and ends within 2 minutes there. Commands share a job, since it
 * takes as long again to prepare one, and only 20 jobs of all pull requests run at once. A file that saves a snapshot
 * leaves it for the next command of its job, which starts from it.
 */
export const realVmJobs: readonly (readonly string[])[] = [
  ['snapshots', 'snapshot-starts', 'secrets'],
  ['certificate-snapshot', 'certificate-snapshot-starts check-pipeline-container'],
  ['check-restarts check-engine-restart', 'check-endings check-containers'],
  ['measurements', 'checks', 'project-image-builds'],
  ['lint', 'harness-agents certificate-project-image'],
  ['project-types', 'engine-machine engine-service-apart', 'programs'],
  ['engine certificate', 'image project-image-lacks'],
  ['lint-in-srt project-image-refusals', 'cpu-shares terminals engine-service check-pushes'],
  ['mediated-machines docker-builds project-images harnesses', 'egress refused-host'],
  ['agent-steps agent-isolation', 'agent-endings agent-checkouts']
]

export const realVmTestFile = (name: string) => `apps/cli/src/environments-${name}.test.ts`

/**
 * What the real-VM tests cover: themselves and their support files, the CLI's and the Runner's code they reach, and the
 * files they read. It leaves out what almost every change reaches, such as `@kitman/core`.
 */
export const realVmTestInputs = [
  `apps/cli/${realVmTests}`,
  'apps/cli/{real-vm-tests,vitest.config}.ts',
  'apps/cli/src/{agent-steps,checkout,checks-in-vm,counting-check,docker-build,egress-decider,engine-downloads,engine-service,environment-checks,environments,fake-claude-model,fake-model-server,fake-sign-in,harnesses,kept-snapshot,linted-repository,lookup-recorder,mediated-machines,own-herdr-core,own-network,real-vm-test-process,runner-authority,runner-harnesses,runner-service,runner-start,secret-proxy-decider,shared-images,snapshot-runs,trusted-host}.test-support.ts',
  'apps/cli/src/{egress-for-tests,engine-service.fixture,runner-process.fixture,share-images,shared-images.test-global-setup}.ts',
  'apps/cli/src/{runner-egress,runner-engine,runner-settings,runner-startup,service-switch,user-unit}.ts',
  'packages/agent-runtime/src/{egress,environment}/*',
  'packages/agent-runtime/src/{agent-backend,agent-step-attempt,agent-step-executor,certificate-trust,check-docker,check-environment,check-environments,check-files,check-postgres,check-postgres-container,check-stall,checkout-files,checkout-git,checks-under-way,command,database-ports,docker-command,docker-home,docker-sandbox,docker-secret-proxy,egress-proxy,environment-shell,environment-snapshots}.ts',
  'packages/agent-runtime/src/{half-close-relay,harness-adapters,harness-sessions,helper-scripts,herdr-core-agent-backend,herdr-core-connection,herdr-executor,jsonc,kitman-mcp-preflight,kvm-host,loop-bundles,loopback-tunnel,machine-processes,package-cache,process-identity,program-environments,program-process,project-image,resource-budget,runner-authority,runner-host-cause,runner-slice,runner-storage,sandbox-command,secret-proxy,srt-sandbox,srt-step,step-containers,step-herdr-core,step-processes,step-secrets,tag-versions,tcp-forwarder,temp-directory,thread-budget,unresolved-dependencies,verification-executor,warm-bases}.ts',
  'packages/agent-runtime/src/{checked-origin,client-hello,detached-process,half-close,kit-program,real-work,unix-sockets,unlinked-workspace}.test-support.ts',
  'packages/agent-runtime/fixtures/{program-rpc-server.ts,packages/relay/**}',
  'docker/environment/*',
  'docs/research/environments/project-types/*.json',
  'scripts/{compile-kitman.ts,platform-images.sh,real-vm-jobs.ts,test-environments.ts}',
  '.github/workflows/ci.yml'
]

const covered = realVmTestInputs.map(glob => new Bun.Glob(glob))

/**
 * What starts the jobs on a pull request already. The merge queue starts them for all of `realVmTestInputs`, which about
 * half of the merges touch, and 20 jobs of all pull requests run at once.
 */
const onPullRequests = [`apps/cli/${realVmTests}`, '.github/workflows/ci.yml'].map(glob => new Bun.Glob(glob))

/** The files of `changed` that the real-VM tests cover. */
export const coveredByRealVmTests = (changed: readonly string[]) =>
  changed.filter(file => covered.some(glob => glob.match(file)))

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
