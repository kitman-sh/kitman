import { ChangeRequestResult, defineLoop, discardBranch, profileChange, runContext } from '@kitman-sh/sdk/loop'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { implementer } from './agents'
import { opened } from './opened'

const Input = Schema.Struct({
  host: Schema.String.annotate({ description: 'The host to add to `network`.' }),
  reason: Schema.String.annotate({ description: 'Why the agent that asked for the host needs it.' }),
  askedByRunId: Schema.String.annotate({ description: 'The Run whose agent asked for the host.' }),
  approvedBy: Schema.String.annotate({ description: 'The person who allowed the host for the repository.' }),
  repoBindingId: Schema.optional(Schema.String).annotate({ description: 'The repository to allow the host for.' })
})

const Output = Schema.Struct({
  status: Schema.Literals(['opened', 'refused']).annotate({
    description: 'opened a ChangeRequest, or refused a change that does more than add the host.'
  }),
  reason: Schema.String.annotate({ description: 'What it proposes, or what the change did besides adding the host.' }),
  changeRequest: Schema.optional(ChangeRequestResult).annotate({ description: 'The ChangeRequest that adds the host.' })
})

const Edited = Schema.Struct({
  /** What it changed, or what stopped it. */
  summary: Schema.String
})

/** The `kitman.config.ts` of a repository that had none: it allows `host` and declares nothing else. */
export const configAllowing = (host: string) =>
  `import { defineRepository } from '@kitman-sh/sdk/repository'

export default defineRepository({
  network: ['${host}']
})
`

const prompt = (host: string, pathPrefix: string | undefined) => {
  const directory = pathPrefix === undefined ? "the repository's root" : `\`${pathPrefix}\``

  return [
    `Add the host \`${host}\` to \`network\` in the nearest \`kitman.config.ts\`: the one in ${directory}${pathPrefix === undefined ? '' : ", else in the closest directory above it, up to the repository's root"}. Skip a file that exports \`defineKit\`. Make the \`network\` list when that file has none.`,
    `When there is no such file and ${directory} has a \`kitman.config.ts\` that exports \`defineKit\`, stop there and answer that a Kit's config is in the way: never replace a file that exports \`defineKit\`.`,
    `When there is neither, first run \`kitman verify list --json\` in ${directory}. Then make a \`kitman.config.ts\` there with this:\n\n\`\`\`ts\n${configAllowing(host)}\`\`\``,
    [
      'That new file replaces the tasks Kitman found by their names, so it must keep each one the command listed:',
      '- Each of `checks` goes under `checks` by its `name`, as its `command`, or as `{ command, changedCommand }` when it has a `changedCommand`.',
      '- Each of `conventionalCommands` goes under `commands` by its `name`, as its `command`.',
      ...(pathPrefix === undefined
        ? []
        : [`- Leave out any whose \`workingDirectory\` is not \`${pathPrefix}\`: those are not this package's.`]),
      '- Copy each command line exactly, and add no other key. When it listed none, the file holds only the host.'
    ].join('\n'),
    'Change nothing else, in that file or any other: Kitman drops a change that does more than this.',
    'Then run `kitman validate`, and fix only what you added if it refuses the file. Leave your change uncommitted, and answer with what you changed.'
  ].join('\n\n')
}

type ProfileDifference = Effect.Success<ReturnType<typeof profileChange>>

const changeWords = { added: 'adds', removed: 'removes', changed: 'changes' } as const

const listed = (items: readonly string[]) =>
  items.length > 10 ? `${items.slice(0, 10).join(', ')} and ${items.length - 10} more` : items.join(', ')

/** What the change does besides adding `host`, or that it does not add it; undefined when it adds it and no more. */
const refusalOf = (host: string, { changed, files, config, kitConfig }: ProfileDifference) => {
  const name = host.toLowerCase()
  const paths = [`network.${name}`, `network[${JSON.stringify(name)}]`]

  const adds = changed.some(({ path, change }) => change === 'added' && paths.includes(path))
  const besides = changed.filter(({ path, change }) => change !== 'added' || !paths.includes(path))
  const otherFiles = files.filter(file => file !== config)

  const differs = [
    ...(kitConfig === undefined
      ? []
      : [`${kitConfig} declares a Kit, so the repository has no config there that can list hosts`]),
    ...(adds ? [] : [`it does not add ${host} to network`]),
    ...(besides.length === 0
      ? []
      : [`it also ${listed(besides.map(({ path, change }) => `${changeWords[change]} ${path}`))}`]),
    ...(otherFiles.length === 0 ? [] : [`it also changes the files ${listed(otherFiles)}`])
  ]

  return differs.length === 0 ? undefined : differs.join('; ')
}

/** Text from an agent or a person as one line of code, so a forge reads no mention or Markdown in it. */
const quoted = (text: string) => `\`${text.replaceAll('`', "'").replace(/\s+/gu, ' ').trim()}\``

const body = ({ host, reason, askedByRunId, approvedBy }: typeof Input.Type) =>
  [
    `Adds ${quoted(host)} to \`network\` in \`kitman.config.ts\`, so agents and checks of later Runs on this repository may reach it. A new file also names the checks and commands the repository has already.`,
    [
      `- **Reason:** ${quoted(reason)}`,
      `- **Asked for by Run:** ${quoted(askedByRunId)}`,
      `- **Allowed by:** ${quoted(approvedBy)}`
    ].join('\n'),
    "This changes the repository's gate, so a person approves it, also in a full-auto Team. That Run may reach the host already."
  ].join('\n\n')

/**
 * Proposes a host a person allowed for a repository as a change to its `kitman.config.ts`. Only Kitman starts it. One
 * agent makes the change; the Run opens it only when a Runner finds it adds that host and does nothing else, and
 * otherwise deletes its branch and tells the person what it did.
 */
export default defineLoop({
  id: 'allow-host',
  version: '1.0.0',
  intent: {
    goal: "Propose the host it was given as a change to the repository's `network`, or say why it did not.",
    doneWhen: [
      "The Output's `status` is one of `opened` and `refused`, and its `reason` says why the Run ended there.",
      'When `status` is `opened`, the Output has `changeRequest`.'
    ]
  },
  title: 'Allow a host',
  description:
    'Proposes a host a person allowed for a repository as a change to its kitman.config.ts. Kitman starts it.',
  input: Input,
  output: Output,
  agents: { implementer: 'implementer' },
  checkout: 'write',
  capabilities: ['agent_work', 'verify', 'change_request'],
  run: input =>
    Effect.gen(function* () {
      const { host } = input
      const { repository, branch, baseBranch } = yield* runContext

      yield* implementer('edited', {
        prompt: prompt(host, repository?.repoBinding.pathPrefix),
        output: Edited,
        timeout: '15 minutes'
      })

      const refusal = yield* profileChange('checked', {
        base: `origin/${baseBranch?.branch ?? repository?.defaultBranch ?? 'HEAD'}`,
        head: branch === undefined ? 'HEAD' : `origin/${branch}`
      }).pipe(
        Effect.map(change => refusalOf(host, change)),
        Effect.catchTag('StepFailed', ({ reason }) => Effect.succeed(`Kitman could not compare it: ${reason}`))
      )

      if (refusal !== undefined) {
        const reason = `Kitman dropped the change that should only allow ${host} for the repository: ${refusal}.`

        yield* discardBranch('discarded', { reason })

        return { status: 'refused' as const, reason }
      }

      const { changeRequest } = yield* opened({
        title: `Allow ${host} in kitman.config.ts`,
        body: body(input),
        writeBack: false
      })

      return { status: 'opened' as const, reason: `It proposes ${host} for the repository.`, changeRequest }
    })
})
