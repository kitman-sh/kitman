import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Console from 'effect/Console'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import type { PlatformError } from 'effect/PlatformError'

type ValidationIssue = {
  readonly filePath: string
  readonly blockNumber: number
  readonly message: string
}

const listMarkdownFiles = (directory: string): Effect.Effect<string[], PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filePaths: string[] = []

    for (const entry of (yield* fs.readDirectory(directory)).sort()) {
      const filePath = path.join(directory, entry)
      const info = yield* fs.stat(filePath)

      if (info.type === 'Directory') {
        filePaths.push(...(yield* listMarkdownFiles(filePath)))
        continue
      }

      if (entry.endsWith('.md')) filePaths.push(filePath)
    }

    return filePaths
  })

function validateCodeModeBlock(kind: 'search' | 'execute', code: string): string[] {
  const errors: string[] = []
  const trimmed = code.trim()

  if (!trimmed.startsWith('async')) errors.push('Code Mode block must be an async function')

  if (kind === 'search' && !trimmed.includes('operations')) errors.push('search block should use operation descriptors')

  if (kind === 'execute' && !trimmed.includes('kitman')) errors.push('execute block should use the kitman operation proxy')

  if (/privateKey|bearer|authorization|authStore|process\.env|rawDiff|rawLog|sourceSnapshot/i.test(trimmed)) {
    errors.push('Code Mode example references forbidden credential, environment, or raw-content terms')
  }

  return errors
}

function validateMarkdownFile(filePath: string, content: string): ValidationIssue[] {
  const issues: ValidationIssue[] = []

  if (/```kitman-tool-call/.test(content)) {
    issues.push({ filePath, blockNumber: 0, message: 'legacy kitman-tool-call blocks are not allowed in Code Mode examples' })
  }

  const blockPattern = /```kitman-code-(search|execute)\s*\n([\s\S]*?)\n```/g
  let blockNumber = 0

  for (const match of content.matchAll(blockPattern)) {
    blockNumber += 1
    const kind = match[1] === 'search' ? 'search' : 'execute'
    const code = match[2] ?? ''

    for (const message of validateCodeModeBlock(kind, code)) {
      issues.push({ filePath, blockNumber, message })
    }
  }

  if (blockNumber === 0) {
    issues.push({ filePath, blockNumber: 0, message: 'example has no kitman-code-search or kitman-code-execute blocks' })
  }

  return issues
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const skillDirectory = path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))))
  const markdownFiles = yield* listMarkdownFiles(path.join(skillDirectory, 'examples'))
  const issues: ValidationIssue[] = []

  for (const filePath of markdownFiles) issues.push(...validateMarkdownFile(filePath, yield* fs.readFileString(filePath)))

  if (issues.length === 0) {
    yield* Console.log(`Validated ${markdownFiles.length} Code Mode example markdown files.`)

    return
  }

  yield* Console.error('Kitman Code Mode example validation failed:')

  for (const issue of issues) {
    const block = issue.blockNumber > 0 ? ` block ${issue.blockNumber}` : ''

    yield* Console.error(`- ${path.relative(skillDirectory, issue.filePath)}${block}: ${issue.message}`)
  }

  return yield* new ExampleValidationFailed({ count: issues.length })
})

class ExampleValidationFailed extends Data.TaggedError('ExampleValidationFailed')<{ readonly count: number }> {}

BunRuntime.runMain(program.pipe(Effect.provide(BunServices.layer)))
