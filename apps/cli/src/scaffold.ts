import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import manifest from '../package.json' with { type: 'json' }
import { readUserConfig } from './config'
import { CliError } from './errors'
import { defaultKitName, officialMarketplaceReferences } from '@kitman/core'

declare global {
  /** Replaced with the release version when the release packs this CLI. */
  var KITMAN_CLI_VERSION: string | undefined
}

/** A CLI run from source scaffolds against the newest release. */
const cliVersion = globalThis.KITMAN_CLI_VERSION ?? 'latest'

type Scaffold = {
  /** The Loop id a fork spreads from `@kitman-sh/software-engineering`. */
  readonly fork?: string
}

const packageJson = (name: string, scaffold: Scaffold) =>
  `${JSON.stringify(
    {
      name,
      private: true,
      type: 'module',
      scripts: { test: 'bun test', plan: 'kitman deploy --plan', deploy: 'kitman deploy' },
      dependencies: {
        '@kitman-sh/cli': cliVersion,
        ...(scaffold.fork === undefined ? undefined : { [defaultKitName]: cliVersion }),
        '@kitman-sh/sdk': cliVersion,
        effect: `^${manifest.dependencies.effect}`
      }
    },
    null,
    2
  )}\n`

const exampleConfig = `import { defineKit } from '@kitman-sh/sdk/loop'
import greet from './loops/greet'

export default defineKit({
  loops: [greet]
})
`

const exampleLoop = `import { defineLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { Activity } from 'effect/workflow'

export default defineLoop({
  id: 'greet',
  title: 'Greet',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ greeting: Schema.String }),
  agents: {},
  checkout: 'none',
  capabilities: [],
  run: ({ name }) =>
    Effect.map(
      Activity.make({ name: 'greet', success: Schema.String, execute: Effect.succeed(\`Hello, \${name}\`) }),
      greeting => ({ greeting })
    ),
  // A build runs each check twice, the second time replaying the first from its journal.
  checks: [{ name: 'greets', script: { input: { name: 'Ada' } } }]
})
`

const exampleTest = `import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import greet from './greet'

test('greets by name', async () => {
  const run = await Effect.runPromise(testLoop(greet, { input: { name: 'Ada' } }))

  expect(run.result).toEqual(Exit.succeed({ greeting: 'Hello, Ada' }))
})
`

const forkConfig = (loop: string) => `import { defineKit } from '@kitman-sh/sdk/loop'
import { loops } from '${defaultKitName}'

export default defineKit({
  loops: [
    {
      ...loops['${loop}']
      // Change a field of the Loop here, such as title: 'Our ${loop}'.
    }
  ]
})
`

const forkTest = (loop: string) => `import { expect, test } from 'bun:test'
import config from './kitman.config'

test('declares the forked Loop', () => {
  expect(config.loops.map(loop => loop.id)).toEqual(['${loop}'])
})
`

const pipeline = (
  apiUrl: string,
  workspaceId: string
) => `# Plans on merge requests and deploys the default branch through a Deploy Binding (see README.md).
variables:
  KITMAN_API_URL: ${apiUrl}
  KITMAN_WORKSPACE_ID: ${workspaceId}
  GIT_DEPTH: 0

default:
  image: oven/bun:1
  id_tokens:
    KITMAN_ID_TOKEN:
      aud: $KITMAN_API_URL
  before_script:
    - bun install --frozen-lockfile

kitman-plan:
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
  script:
    - bun test
    - bunx kitman deploy --plan --workspace "$KITMAN_WORKSPACE_ID"

kitman-deploy:
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  resource_group: kitman-deploy
  script:
    - bunx kitman deploy --workspace "$KITMAN_WORKSPACE_ID"
`

const readme = (name: string, scaffold: Scaffold) =>
  [
    `# ${name}`,
    '',
    scaffold.fork === undefined
      ? 'A Kitman Kit: its Loops and Agents are declared in `kitman.config.ts`.'
      : `A Kitman Kit that forks the \`${scaffold.fork}\` Loop of \`${defaultKitName}\` by spreading it in \`kitman.config.ts\`. Change a field there; once deployed, the fork replaces the installed Loop in its layer.`,
    '',
    '1. `bun install`, then `bun test`.',
    '2. `bunx kitman deploy --plan` shows what deploying would change.',
    '3. Push this repository to GitLab, then let its CI deploy the default branch: a Workspace owner or admin runs',
    '   `bunx kitman deploy bind --branch main` (add `--team <team>` to deploy to one Team).',
    '4. Merge requests print the plan, and merging deploys. `.gitlab-ci.yml` names the Workspace to deploy to.',
    ''
  ].join('\n')

/** Writes a new Kit into `directory`; refuses one that already holds a Kit. */
export const scaffoldKit = (directory: string, scaffold: Scaffold = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = path.resolve(directory)

    if (scaffold.fork !== undefined) {
      const loops = officialMarketplaceReferences.find(kit => kit.package === defaultKitName)?.loops ?? []

      if (!loops.some(loop => loop.id === scaffold.fork))
        return yield* new CliError({
          message: `${defaultKitName} has no Loop ${scaffold.fork}; fork one of ${loops.map(loop => loop.id).join(', ')}`
        })
    }

    for (const file of ['package.json', 'kitman.config.ts'])
      if (yield* fs.exists(path.join(root, file)))
        return yield* new CliError({
          message: `${path.join(root, file)} already exists; scaffold into a new directory`
        })

    const config = yield* readUserConfig().pipe(Effect.orElseSucceed(() => undefined))

    const name = path
      .basename(root)
      .toLowerCase()
      .replace(/[^a-z0-9-._~]/g, '-')

    const files = {
      'package.json': packageJson(name, scaffold),
      '.gitignore': 'node_modules\n',
      '.gitlab-ci.yml': pipeline(config?.apiUrl ?? '<Kitman API URL>', config?.activeWorkspaceId ?? '<workspace id>'),
      'README.md': readme(name, scaffold),
      ...(scaffold.fork === undefined
        ? { 'kitman.config.ts': exampleConfig, 'loops/greet.ts': exampleLoop, 'loops/greet.test.ts': exampleTest }
        : { 'kitman.config.ts': forkConfig(scaffold.fork), 'kitman.config.test.ts': forkTest(scaffold.fork) })
    }

    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
      yield* fs.writeFileString(path.join(root, file), content)
    }

    yield* Console.log(
      `Scaffolded ${name} in ${root}. Run bun install and bun test there, then read README.md to deploy it.`
    )
  })
