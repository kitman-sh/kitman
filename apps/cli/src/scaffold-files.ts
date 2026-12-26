import { defaultKitName } from '@kitman/core'
import manifest from '../package.json' with { type: 'json' }
import shippedSteps from './shipped-steps.generated.json' with { type: 'json' }

declare global {
  /** Replaced with the release version when the release packs this CLI. */
  var KITMAN_CLI_VERSION: string | undefined
}

/** A CLI run from source scaffolds against the newest release. */
const cliVersion = globalThis.KITMAN_CLI_VERSION ?? 'latest'

export type Scaffold = {
  /** The Loop id a fork forks from `@kitman-sh/software-engineering`. */
  readonly fork?: string
}

/** A Step a shipped Loop calls, as `shipped-steps.generated.json` lists it. */
export type ShippedLoopStep = { readonly name: string; readonly from: string; readonly exported?: string }

const shippedLoopSteps: ReadonlyMap<string, readonly ShippedLoopStep[]> = new Map(Object.entries(shippedSteps))

/** The Steps each shipped Loop calls, in outline order, by Loop id. */
export const loopSteps = (loop: string) => shippedLoopSteps.get(loop) ?? []

/** The first Step a fork of `loop` can replace from the Kit's `steps`, if any. */
export const replacedStep = (loop: string) =>
  loopSteps(loop).find(step => step.from === defaultKitName && step.exported?.startsWith('steps.') === true)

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
import fix from './loops/fix'

export default defineKit({
  loops: [fix]
})
`

/** A Loop that defines two Steps, as the authoring guide's first example does. */
export const exampleLoop = `import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { agent, defineLoop, step, verify } from '@kitman-sh/sdk/loop'

const implementer = agent('implementer')

export class Fixed extends Schema.TaggedClass<Fixed>()('Fixed', { summary: Schema.String }) {}

export class CannotFix extends Schema.TaggedError<CannotFix>()('CannotFix', { reason: Schema.String }) {}

const FixAnswer = Schema.Struct({ fixed: Schema.Boolean, summary: Schema.String })

/** An agent fixes the ticket on the Run's branch, or says why it cannot. */
export const fixed = step('fixed', {
  payload: { ticket: Schema.String.annotate({ description: 'The ticket to fix.' }) },
  success: Fixed,
  error: CannotFix,
  run: ({ ticket }) =>
    Effect.gen(function* () {
      const answer = yield* implementer('fix', { prompt: \`Fix \${ticket}.\`, output: FixAnswer })

      return answer.fixed ? new Fixed({ summary: answer.summary }) : yield* new CannotFix({ reason: answer.summary })
    })
})

export class Passed extends Schema.TaggedClass<Passed>()('Passed', { revision: Schema.String }) {}

export class ChecksFailed extends Schema.TaggedError<ChecksFailed>()('ChecksFailed', {
  failed: Schema.Array(Schema.String)
}) {}

/** Runs the repository's checks at the Run's head. */
export const checked = step('checked', {
  payload: {},
  success: Passed,
  error: ChecksFailed,
  run: () =>
    Effect.gen(function* () {
      const evidence = yield* verify('checks', {})
      const failed = evidence.checks.filter(check => check.status === 'failed').map(check => check.name)

      return evidence.passed ? new Passed({ revision: evidence.revision }) : yield* new ChecksFailed({ failed })
    })
})

export default defineLoop({
  id: 'fix',
  title: 'Fix',
  input: Schema.Struct({ ticket: Schema.String.annotate({ description: 'The ticket to fix.' }) }),
  output: Schema.Struct({
    status: Schema.Literals(['fixed', 'not_fixed', 'red']),
    summary: Schema.String.annotate({ description: 'What changed, or why nothing did.' })
  }),
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify'],
  run: ({ ticket }) =>
    Effect.gen(function* () {
      const { summary } = yield* fixed({ ticket })
      const { revision } = yield* checked({})

      return { status: 'fixed' as const, summary: \`\${summary} Checks passed at \${revision}.\` }
    }).pipe(
      Effect.catchTags({
        CannotFix: ({ reason }) => Effect.succeed({ status: 'not_fixed' as const, summary: reason }),
        ChecksFailed: ({ failed }) =>
          Effect.succeed({ status: 'red' as const, summary: \`Failed: \${failed.join(', ')}\` })
      })
    ),
  // A build runs each check twice, the second time replaying the first from its journal.
  checks: [
    {
      name: 'fixes',
      script: {
        input: { ticket: 'KIT-1' },
        outputs: { 'fixed/fix': { fixed: true, summary: 'Guarded the empty list.' } }
      }
    }
  ]
})
`

/** A test that scripts one of the example Loop's Steps, as the authoring guide's does. */
export const exampleTest = `import { expect, test } from 'bun:test'
import { testLoop } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import fix, { checked, ChecksFailed, Fixed, fixed } from './fix'

test('reports the checks that failed after the fix', async () => {
  const run = await Effect.runPromise(
    testLoop(fix, {
      input: { ticket: 'KIT-1' },
      steps: {
        fixed: fixed.succeeded(new Fixed({ summary: 'Guarded the empty list.' })),
        checked: checked.failed(new ChecksFailed({ failed: ['unit-tests'] }))
      }
    })
  )

  expect(run.result).toEqual(Exit.succeed({ status: 'red', summary: 'Failed: unit-tests' }))
})
`

const stepLine = (step: ShippedLoopStep) =>
  `//   ${step.exported ?? step.name}${step.from === defaultKitName ? '' : ` (from ${step.from})`}${step.exported === undefined ? ', called by another Step' : ''}`

/** A fork of a shipped Loop that replaces its first Step of its own with a Layer and lists the rest. */
export const forkConfig = (loop: string) => {
  const replaced = replacedStep(loop)
  const listed = loopSteps(loop)

  if (replaced?.exported === undefined)
    return `import { defineKit } from '@kitman-sh/sdk/loop'
import { loops } from '${defaultKitName}'

export default defineKit({
  loops: [
    {
      ...loops['${loop}']
      // ${loop} defines no Step of its own to replace; change a field of the Loop here, such as title: 'Our ${loop}'.
    }
  ]
})
`

  const shipped = `shipped${replaced.name.charAt(0).toUpperCase()}${replaced.name.slice(1)}`

  return `import { defineKit, defineLoop } from '@kitman-sh/sdk/loop'
import { loops, steps } from '${defaultKitName}'

// ${loop} calls these Steps, in order; a Layer in \`provide\` replaces any exported one:
${listed.map(stepLine).join('\n')}
const ${shipped} = ${replaced.exported}.run.defaultValue()

export default defineKit({
  loops: [
    defineLoop({
      ...loops['${loop}'],
      // Runs the shipped Step; change what it is asked, or do the work another way, here.
      provide: ${replaced.exported}.layer(payload => ${shipped}(payload))
    })
  ]
})
`
}

export const forkTest = (loop: string) => {
  const replaced = replacedStep(loop)

  return `import { expect, test } from 'bun:test'
import config from './kitman.config'

test('${replaced === undefined ? 'declares the forked Loop' : `forks ${loop} and replaces ${replaced.name}`}', () => {
  expect(config.loops.map(loop => loop.id)).toEqual(['${loop}'])${
    replaced === undefined
      ? ''
      : `
  expect(config.loops[0]?.provide).toBeDefined()`
  }
})
`
}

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
    - bun run kitman deploy --plan --workspace "$KITMAN_WORKSPACE_ID"

kitman-deploy:
  rules:
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH
  resource_group: kitman-deploy
  script:
    - bun run kitman deploy --workspace "$KITMAN_WORKSPACE_ID"
`

const readme = (name: string, scaffold: Scaffold) =>
  [
    `# ${name}`,
    '',
    scaffold.fork === undefined
      ? 'A Kitman Kit: its Loops and Agents are declared in `kitman.config.ts`. `loops/fix.ts` is a Loop that defines two Steps, and `loops/fix.test.ts` tests it by scripting one.'
      : `A Kitman Kit that forks the \`${scaffold.fork}\` Loop of \`${defaultKitName}\` in \`kitman.config.ts\`, which lists the Steps the Loop calls. ${
          replacedStep(scaffold.fork) === undefined
            ? 'Change a field there'
            : 'Change what the replaced Step does there, or replace another the same way'
        }; once deployed, the fork replaces the installed Loop in its layer.`,
    '',
    '1. `bun install`, then `bun test`.',
    '2. `bun run kitman deploy --plan` shows what deploying would change.',
    '3. Push this repository to GitLab, then let its CI deploy the default branch: a Workspace owner or admin runs',
    '   `bun run kitman deploy bind --branch main` (add `--team <team>` to deploy to one Team).',
    '4. Merge requests print the plan, and merging deploys. `.gitlab-ci.yml` names the Workspace to deploy to.',
    ''
  ].join('\n')

/** The files a new Kit holds, by path; `apiUrl` and `workspaceId` go into its pipeline. */
export const scaffoldFiles = (
  name: string,
  scaffold: Scaffold,
  target: { readonly apiUrl: string; readonly workspaceId: string }
) => ({
  'package.json': packageJson(name, scaffold),
  '.gitignore': 'node_modules\n',
  '.gitlab-ci.yml': pipeline(target.apiUrl, target.workspaceId),
  'README.md': readme(name, scaffold),
  ...(scaffold.fork === undefined
    ? { 'kitman.config.ts': exampleConfig, 'loops/fix.ts': exampleLoop, 'loops/fix.test.ts': exampleTest }
    : { 'kitman.config.ts': forkConfig(scaffold.fork), 'kitman.config.test.ts': forkTest(scaffold.fork) })
})
