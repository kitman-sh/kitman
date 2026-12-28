import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { scriptUse, type ScriptUse } from './claude-script'
import { ownText } from './opencode-store'

/** An agent can start calls without end; a real one has a few running. */
const maxTracked = 1024

const maxIdChars = 240

const askTool = /^mcp__kitman__(?:ask|submit_output)$/

/** Claude Code gives a script's own calls such ids, and writes them only after the script's result. */
const isScriptCall = (id: string) => id.startsWith('repl_')

const backgroundStarted =
  /(?:went on as task|running in background with ID:|Monitor started \(task) ([\w-]{1,80})|MCP tool "([^"]{1,200})" is still running[^\n]{0,80}moved to the background as task ([\w-]{1,80})/g

const leftRunning = /still running when the script ended[^\n]*? results came: ([\w, ]+)\./

const endedTask = /<(?:task-id|tool-use-id)>([\w-]{1,240})</g

const resultText = (content: JsonValue | undefined) =>
  RuntimeType.isString(content)
    ? content
    : Array.isArray(content)
      ? content
          .flatMap(block => (RuntimeType.isJsonObject(block) && RuntimeType.isString(block.text) ? [block.text] : []))
          .join('\n')
      : ''

const startsInBackground = (name: string, input: JsonValue | undefined) => {
  const asked = RuntimeType.isJsonObject(input) ? input.run_in_background : undefined

  return name === 'Monitor' || asked === true || (name === 'Agent' && asked !== false)
}

/** The notification that a background task ended, which reaches a turn under way as a queued command. */
const notification = (line: JsonObject) => {
  const said = line.type === 'user' && RuntimeType.isJsonObject(line.message) ? line.message.content : undefined
  const text = line.type === 'queue-operation' ? line.content : said

  return RuntimeType.isString(text) && text.startsWith('<task-notification>') && text.includes('<status>')
    ? text
    : undefined
}

/**
 * Follows what a Claude Code session has running, to tell an agent that only waits for an answer from one that works.
 * An `ask` in a script is no evidence of its own: the session shows it only once the script has ended.
 */
export const claudeActivity = () => {
  const running = new Map<string, ScriptUse>()
  /** What runs on beside the conversation, by task id and call id; one whose end is never told stays. */
  const background = new Set<string>()
  /** The tools whose calls the script that ended last left running. */
  let left: ReadonlySet<string> = new Set()
  let workedAt: number | undefined

  const inBackground = (id: string) => {
    if (background.size < maxTracked && id.length <= maxIdChars) background.add(ownText(id))
  }

  const called = (id: string, name: string, input: JsonValue | undefined, now: number) => {
    if (startsInBackground(name, input) || (isScriptCall(id) && left.has(name))) inBackground(id)

    if (isScriptCall(id)) return
    const code = name === 'REPL' && RuntimeType.isJsonObject(input) ? input.code : undefined
    const use = askTool.test(name) ? 'waits' : RuntimeType.isString(code) ? scriptUse(code) : 'works'

    if (use === 'works' || (RuntimeType.isString(code) && code.includes('mcp__kitman__ask'))) workedAt = now

    if (running.size < maxTracked && id.length <= maxIdChars) running.set(ownText(id), use)
  }

  const returned = (id: string, text: string, now: number) => {
    if (isScriptCall(id)) return

    if (running.get(id) === 'works') workedAt = now
    running.delete(id)

    if (text.includes('[Subagent hand-back]')) background.delete(id)

    for (const [, task, server, moved] of text.matchAll(backgroundStarted)) {
      if (task !== undefined) inBackground(task)

      if (moved !== undefined && server !== 'kitman/ask' && server !== 'kitman/submit_output') inBackground(moved)
    }

    left = new Set((leftRunning.exec(text)?.[1] ?? '').split(', ').filter(tool => tool !== '' && !askTool.test(tool)))
  }

  return {
    saw: (line: JsonValue | undefined, now: number) => {
      if (!RuntimeType.isJsonObject(line)) return
      workedAt ??= now

      for (const [, id = ''] of notification(line)?.matchAll(endedTask) ?? []) background.delete(id)
      const content = RuntimeType.isJsonObject(line.message) ? line.message.content : undefined

      if (!Array.isArray(content)) return

      for (const block of content) {
        if (!RuntimeType.isJsonObject(block)) continue

        if (line.type === 'assistant' && block.type === 'tool_use') {
          if (RuntimeType.isString(block.id) && RuntimeType.isString(block.name))
            called(block.id, block.name, block.input, now)
        } else if (line.type === 'user' && block.type === 'tool_result' && RuntimeType.isString(block.tool_use_id))
          returned(block.tool_use_id, resultText(block.content), now)
      }
    },
    /** Counts work the session's lines do not show, such as a subagent's. */
    worked: (now: number) => {
      workedAt = now
    },
    /** Whether something runs and all of it can only wait, with nothing left running in the background. */
    onlyWaits: () => running.size > 0 && background.size === 0 && [...running.values()].every(use => use === 'waits'),
    /** Whether the agent did nothing for `millis` but wait and look again. */
    idleFor: (millis: number, now: number) => workedAt !== undefined && now - workedAt >= millis
  }
}
