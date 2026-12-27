// What the files in docs/research/environments/project-types/ hold, and the page of all of them.
import { encodePrettyJsonString } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schema from 'effect/Schema'

export const StepName = Schema.Literals(['install', 'test', 'build'])

export type StepName = typeof StepName.Type

const AddressClass = Schema.Literals([
  'registries and their file hosts',
  'Docker Hub and other public image registries',
  'Debian and Ubuntu packages',
  'GitHub downloads',
  'toolchain downloads',
  'usage data'
])

/** What is known of an address, whichever project reaches it. */
export const AddressFacts = Schema.Struct({
  class: AddressClass,
  /** For a wildcard: why the exact names are not enough. */
  wildcard: Schema.optionalKey(Schema.String),
  /** How anyone can publish a page there, or send it data. */
  uploads: Schema.optionalKey(Schema.Struct({ how: Schema.String, source: Schema.String })),
  /** How an address that a step needs for its answers also counts who asks. */
  countsUse: Schema.optionalKey(Schema.Struct({ how: Schema.String, source: Schema.String }))
})

export type AddressFacts = typeof AddressFacts.Type

export const ProjectTypeResult = Schema.Struct({
  title: Schema.String,
  repository: Schema.String,
  commit: Schema.String,
  date: Schema.String,
  /** The id of the Environment image, its config's digest. */
  image: Schema.String,
  engine: Schema.String,
  architecture: Schema.String,
  cpus: Schema.Int,
  memoryMib: Schema.Int,
  /** The last run: a fresh VM that could reach `addresses` and nothing else. */
  steps: Schema.Array(
    Schema.Struct({
      step: StepName,
      command: Schema.String,
      exitCode: Schema.Int,
      seconds: Schema.Int,
      /** Why it cannot pass, in its own words. */
      cannot: Schema.optionalKey(Schema.String),
      refused: Schema.Array(Schema.String),
      /** Connections that were closed for another reason than their name. */
      closed: Schema.optionalKey(Schema.Array(Schema.String))
    })
  ),
  addresses: Schema.Array(
    Schema.Struct({
      address: Schema.String,
      ...AddressFacts.fields,
      /**
       * The step that failed in a fresh VM with every other address here, but not this one. If that step cannot pass, it
       * was refused this address, which may not be why it fails.
       */
      neededBy: StepName,
      /** What that step then said. */
      failure: Schema.String
    })
  ),
  notes: Schema.Array(Schema.String)
})

export type ProjectTypeResult = typeof ProjectTypeResult.Type

const ResultFile = Schema.fromJsonString(ProjectTypeResult)

const cell = (text: string) => text.replaceAll('|', String.raw`\|`)

const code = (text: string) => `\`${text.replaceAll('`', "'")}\``

const row = (cells: readonly string[]) => `| ${cells.map(cell).join(' | ')} |`

const table = (head: readonly string[], rows: readonly (readonly string[])[]) =>
  [row(head), row(head.map(() => '---')), ...rows.map(row)].join('\n')

const stepResult = ({ steps }: ProjectTypeResult, name: StepName) => {
  const step = steps.find(({ step }) => step === name)

  if (step === undefined) return 'not run'

  return step.exitCode === 0 ? `passes, ${step.seconds} s` : 'cannot pass'
}

const marks = ({ class: kind, uploads, countsUse, wildcard }: ProjectTypeResult['addresses'][number]) =>
  [
    ...(kind === 'usage data' ? ['**usage data**'] : []),
    ...(uploads === undefined ? [] : [`**takes uploads**: [${uploads.how}](${uploads.source})`]),
    ...(countsUse === undefined ? [] : [`**counts use**: [${countsUse.how}](${countsUse.source})`]),
    ...(wildcard === undefined ? [] : [`wildcard: ${wildcard}`])
  ].join('; ')

const section = (result: ProjectTypeResult, usageData: readonly string[]) => {
  const refused = [...new Set(result.steps.flatMap(step => step.refused.map(host => `${host} ${step.step}`)))].map(
    entry => {
      const [host = '', step = ''] = entry.split(' ')

      return `${code(host)} in ${step}${usageData.includes(host) ? ' (**usage data**)' : ''}`
    }
  )

  return [
    `## ${result.title}`,
    `[${result.repository.replace('https://github.com/', '')}](${result.repository}/tree/${result.commit}) at \`${result.commit}\`, run on ${result.date} in a VM with ${result.cpus} processors and ${result.memoryMib} MiB, with ${result.engine} on ${result.architecture} and image ${code(result.image)}.`,
    result.steps.map(({ step, command }) => `- ${step}: ${code(command)}`).join('\n'),
    ...result.steps.flatMap(({ step, cannot }) =>
      cannot === undefined ? [] : [`The ${step} step cannot pass. It says: ${code(cannot)}`]
    ),
    table(
      ['Address', 'Class', 'Fails without it', 'What the step then says', 'Marks'],
      result.addresses.map(entry => [
        code(entry.address),
        entry.class,
        entry.neededBy,
        code(entry.failure),
        marks(entry)
      ])
    ),
    refused.length === 0
      ? 'No name was refused in the last run.'
      : `Refused in the last run, which the steps did without: ${refused.join(', ')}.`,
    ...result.steps.flatMap(({ step, closed }) =>
      closed === undefined ? [] : [`Egress also closed these in ${step}, for the reason given: ${closed.join(', ')}.`]
    ),
    ...(result.notes.length === 0 ? [] : [result.notes.map(note => `- ${note}`).join('\n')])
  ].join('\n\n')
}

/** The page of all project types. `usageData` names the addresses that stay blocked. */
export const projectTypesPage = (results: readonly ProjectTypeResult[], usageData: readonly string[]) =>
  `${[
    '<!-- Written by scripts/project-type-hosts.ts from the files in project-types/. Do not edit it. -->',
    '# Which addresses does each type of project need?',
    "Each project below was installed, tested and, where it has a Dockerfile, built in Kitman's default Environment image, with every address refused but the ones listed for it.",
    table(
      ['Type', 'Install', 'Test', 'Build', 'Addresses'],
      results.map(result => [
        result.title,
        stepResult(result, 'install'),
        stepResult(result, 'test'),
        stepResult(result, 'build'),
        result.addresses
          .map(({ address, uploads, countsUse }) => {
            const marked = [
              ...(uploads === undefined ? [] : ['uploads']),
              ...(countsUse === undefined ? [] : ['counts use'])
            ]

            return `${code(address)}${marked.length === 0 ? '' : ` (${marked.join(', ')})`}`
          })
          .join(', ')
      ])
    ),
    `## How an address got here

\`bun scripts/project-type-hosts.ts <type>\` repeats all of it for one type, and writes its file in [\`project-types\`](project-types) and this page. The types are the names of those files. It needs KVM, Docker and a systemd user manager, and took 10 to 20 minutes for most of these, and up to an hour or more for Rust, Rails and Compose.

1. A VM starts with \`PackageRegistryHosts\` as its list. When a step fails, the names it was refused are added and it runs again. A name that has no class yet is never opened: the script stops and asks for one.
2. For each address reached or added, a fresh VM runs every step without it. If they do as well as before, it is dropped for good; an address that takes uploads is tried first. If one fails and the address was refused in it, the address stays, with that step and what it said. A step that cannot pass even with all it asks for keeps each address it was refused, so that the reason given for it is not a refusal. A step that is not done in 20 minutes has failed.
3. A last fresh VM runs with only the addresses that stayed. Its results are the ones here.

The VM's names resolve inside it, and Kitman's Egress decides each connection by the name it carries.

## What this does not show

- The checkout comes from the machine, so a repository's own host is not in a list.
- One project stands for its type. Another can need more, such as one whose packages download files as they install.
- A download host can depend on where and when it is asked: Docker Hub and GitHub may name another one.
- Where two addresses can stand in for each other, only one is listed. The other was refused without harm.
- The times are from one run on a machine that did other work too.
- An address without a mark for uploads was not proven to refuse them. The marks name what is documented, and so do those for counting use.
- Usage data: these addresses are never opened, and a step that reaches for one is listed as refused: ${usageData.map(code).join(', ')}. A type that lists none did not reach for one in its last run; that does not show that its tools never would.
- Only x64 was run, unless a file says otherwise.`,
    ...results.map(result => section(result, usageData))
  ].join('\n\n')}\n`

export const projectTypesDirectory = `${import.meta.dir}/../docs/research/environments`

/** Every result kept in `directory`, by its file's name. */
export const readResults = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const files = (yield* fs.readDirectory(`${directory}/project-types`)).filter(file => file.endsWith('.json'))

    return yield* Effect.forEach(files.toSorted(), file =>
      Effect.flatMap(fs.readFileString(`${directory}/project-types/${file}`), Schema.decodeEffect(ResultFile))
    )
  })

export const writeResult = Effect.fnUntraced(function* (directory: string, type: string, result: ProjectTypeResult) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(`${directory}/project-types`, { recursive: true })

  const encoded = yield* Schema.encodeEffect(ProjectTypeResult)(result)
  yield* fs.writeFileString(`${directory}/project-types/${type}.json`, `${yield* encodePrettyJsonString(encoded)}\n`)
})

export const writePage = Effect.fnUntraced(function* (directory: string, usageData: readonly string[]) {
  const fs = yield* FileSystem.FileSystem
  yield* fs.writeFileString(`${directory}/project-types.md`, projectTypesPage(yield* readResults(directory), usageData))
})
