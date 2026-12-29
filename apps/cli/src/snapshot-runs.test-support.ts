import { CheckPostgresImage } from '@kitman/agent-runtime/check-postgres-container'
import { Engine, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { readCommandOutput } from '@kitman/agent-runtime/environment/engine-suite.test-support'
import { makeEnvironmentSnapshots } from '@kitman/agent-runtime/environment-snapshots'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import { verifyingOn } from './checks-in-vm.test-support'
import { checkedWork, defaultBudget, smallBudget, verifications } from './environment-checks.test-support'
import { EngineFilesUnderTest, images, kitmanImage } from './environments.test-support'

/** A Runner under test that keeps snapshots, and the project whose Environments start from one. */
export const snapshotRuns = Effect.gen(function* () {
  const { engine, runnerId, left } = yield* verifications
  const files = yield* EngineFilesUnderTest
  const onGitHub = yield* Config.Boolean('GITHUB_ACTIONS').pipe(Config.withDefault(false))
  const answeredAfter: number[] = []
  let saves = 0

  /** What asks, as soon as a restored Environment for checks started, until its Postgres answers. */
  const asked = `until docker exec $(docker ps --quiet) psql --host 127.0.0.1 --username postgres --command 'select 1'; do sleep 0.05; done`
  /** When the restore of each Environment for checks began. */
  const restored = new Map<string, number>()

  const watched: EngineValue = {
    ...engine,
    save: (environment, file) => Effect.tap(engine.save(environment, file), () => Effect.sync(() => void (saves += 1))),
    restore: (file, spec) =>
      Effect.gen(function* () {
        const startedAt = performance.now()
        const environment = yield* engine.restore(file, spec)

        if (environment.work.kind === 'check') restored.set(environment.id, startedAt)

        return environment
      }),
    start: environment =>
      Effect.gen(function* () {
        yield* engine.start(environment)
        const startedAt = restored.get(environment)

        if (startedAt === undefined) return
        yield* engine.run(environment, { command: ['sh', '-c', asked] }).pipe(
          Effect.flatMap(command => Effect.provideService(readCommandOutput(command), Engine, engine)),
          Effect.orDie
        )
        answeredAfter.push(performance.now() - startedAt)
      })
  }

  const snapshots = yield* makeEnvironmentSnapshots({ directory: files.snapshots })
  const { verify: verifyWith } = yield* verifyingOn(watched, { files, image: yield* kitmanImage, runnerId, snapshots })

  /** Notes how much of an earlier one's it meets in Docker, and leaves some there itself. */
  const setup = [
    'mkdir -p node_modules',
    'until docker info >/dev/null 2>&1; do sleep 0.1; done',
    'echo installed beside $({ docker ps --all --quiet --filter label=helper; docker network ls --quiet --filter label=helper; docker volume ls --quiet --filter label=helper; } | wc -l) >>node_modules/log',
    'docker network create --label helper helpers-$$',
    'docker volume create --label helper helper-$$',
    `docker run --detach --label helper --network helpers-$$ --volume helper-$$:/data ${images.alpine} sleep 600`
  ].join(' && ')

  const project = {
    'kitman.config.ts': `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  commands: { setup: '${setup}' },
  checks: { database: 'true' },
  network: ['mirror.gcr.io'],
  sandbox: { services: [{ kind: 'postgres', checks: ['database'] }] }
})
`,
    '.gitignore': 'node_modules\n',
    '.tool-versions': 'jq 1.8.2\n'
  }

  /** The results of the checks `names` of the origin's `feature`, or of all of them. */
  const verify = (origin: { readonly url: string; readonly feature: string }, names?: readonly string[]) =>
    verifyWith(checkedWork(origin, []), {
      budget: onGitHub ? smallBudget : defaultBudget,
      resolveChecks: () =>
        Effect.succeed({ checks: allChecks.filter(({ name }) => names === undefined || names.includes(name)) })
    }).pipe(Effect.map(({ evidence }) => evidence?.head.checks))

  return { verify, answeredAfter, saves: () => saves, left, onGitHub, project, store: files.snapshots }
})

const allChecks = [
  {
    name: 'database',
    command: `docker run --rm --network host ${CheckPostgresImage} psql "$POSTGRES_URL" --tuples-only --no-align --command 'select 1'`
  },
  { name: 'tools', command: 'jq --version' },
  { name: 'packages', command: 'cat node_modules/log' },
  { name: 'clean', command: 'git status --porcelain && git rev-parse HEAD' }
]
