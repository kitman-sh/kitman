import { scopeTasksText } from '@kitman/core/scope-tasks.generated'

type CodeModeSkill = {
  readonly name: string
  readonly summary: string
  readonly body: string
}

const ExecuteSkillBody = `# execute

Run JavaScript/TypeScript-like code in a sandbox with a host-side Kitman operation proxy.

## Workflow

1. Search descriptors: \`const matches = kitman.search({ query: "answer run question" })\`. Each item has \`name\`, \`path\` such as \`'runs.answer'\`, \`inputTypeScript\` and \`summary\`.
2. Describe an operation: \`const details = await kitman.describe.operation({ path: matches.items[0].path })\`, or pass \`name: 'answerRun'\`. It returns the descriptor itself, not an envelope: read \`details.inputTypeScript\`, not \`details.data\`. An unknown operation returns \`{ error: { code: 'operation_not_found', message, suggestions } }\`.
3. Call an operation: \`const result = await kitman.tasks.list({ teamId })\`.
4. Branch on the envelope: \`if (!result.ok) return result.error.message\`.
5. Use \`emit(value)\` for user-visible output and \`return\` for structured data the model should read.
6. If execution pauses, ask the user or follow the approval URL, then call \`resume\` with the returned \`executionId\` and explicit \`action: 'accept'\` only after approval.

## Docs

How Kitman works, such as Kits, Agents and their layers (\`extends\`, \`harness\`, \`fallbacks\`), Loops, Runners and the CLI, is in Kitman's docs, which ship with this version and search offline:

- \`const found = await kitman.docs.search({ query: "override an agent harness for a team" })\` returns ranked sections, each with \`title\`, \`path\`, \`excerpt\` and \`link\`. Pass \`limit\` for more than 8.
- \`const section = await kitman.docs.read({ path: found.items[0].path })\` returns a section's full text; a guide's path alone reads the whole guide.
- Search the docs before reading the SDK's \`.d.ts\` files or guessing CLI syntax. \`kitman docs search "<query>"\` does the same in a terminal.

## Rules

- Operation calls return \`{ ok: true, data }\` or \`{ ok: false, error }\`.
- Use generated descriptor schemas and examples as the source of truth; do not inspect Kitman source to discover call shapes.
- \`kitman.search\` returns exact callable paths: \`path: 'runs.answer'\` is called as \`kitman.runs.answer(...)\`. Prefer those paths over guessing namespaces.
- \`kitman.describe.operation\` takes \`path\` or \`name\` and returns, bare, the summary, input schema, generated TypeScript shapes, examples, auth notes, and approval policy. Pass \`full: true\` for the output JSON Schema too.
- \`kitman.call(operationName, args)\` is available for dynamic calls.
- \`kitman.search\` finds operations; \`kitman.docs.search\` finds how Kitman's concepts work.
- A string over 2,000 characters nested in what you return or emit is cut. Return that field on its own, or call execute with \`full: true\`, to read it whole.
- \`teamTasks.*\` and \`taskThread.*\` take a Task's key, such as \`KIT-12\`, wherever they take its id. A missing \`workspaceId\` is the session's Workspace.
- What you return leaves out a Task's \`id\` beside its \`key\` and every \`workspaceId\` equal to the session's. Call execute with \`full: true\` to see them.
- Direct network access is denied. Use \`kitman.*\` operations only.
- Credentials, bearer tokens, private keys, raw auth stores, env, filesystem, and child processes are not available in the sandbox.
- Routine reads and work-loop updates should not pause. Destructive, authority-expanding, governance, and external-delivery operations may pause for approval.
`

/** How to scope a Task: the docs guide, served as a skill in Code Mode and in a Step. */
export const scopeTasksSkill: CodeModeSkill = {
  name: 'scope-tasks',
  summary: 'How to scope a Task. Read it before you create a Task or write a ticket.',
  body: scopeTasksText
}

const CodeModeSkills: readonly CodeModeSkill[] = [
  {
    name: 'execute',
    summary: "How to search, describe, call, emit, and resume Kitman Code Mode operations, and search Kitman's docs.",
    body: ExecuteSkillBody
  },
  scopeTasksSkill
]

export function renderSkillsIndex() {
  return [
    'Available skills. Fetch one with `skills({ name: "<name>" })`.',
    '',
    ...CodeModeSkills.map(skill => `- \`${skill.name}\` — ${skill.summary}`)
  ].join('\n')
}

export function findCodeModeSkill(name: string) {
  return CodeModeSkills.find(skill => skill.name === name)
}
