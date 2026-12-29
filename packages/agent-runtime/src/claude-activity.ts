import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import { toolUse } from './claude-script'
import { ownText } from './opencode-store'
import type { ToolUse } from './shell-command'

/** An agent can start calls without end; a real one has a few running. */
const maxTracked = 1024

const maxIdChars = 240

/** An agent waiting for an answer looks at a thing or two between sleeps; one that reads on is working. */
const looksPerWait = 3

/** How many times longer an agent may sit idle beside work still running, before that is taken for a server left on. */
const patienceBesideWork = 3

/** Claude Code gives a script's own calls such ids, and writes them only after the script's result. */
const isScriptCall = (id: string) => id.startsWith('repl_')

const movedToBackground =
  /^MCP tool "[^"]{1,200}" is still running[^\n]{0,80}moved to the background as task ([\w-]{1,80})/

const endedTask = /<(?:task-id|tool-use-id)>([\w-]{1,240})</g

const textOf = (content: JsonValue | undefined) => {
  const first = Array.isArray(content) ? content[0] : content
  const text = RuntimeType.isJsonObject(first) ? first.text : first

  return RuntimeType.isString(text) ? text : ''
}

/** The task a call goes on as in the background, from the result Claude Code keeps beside what the model reads. */
const backgroundTask = (name: string, result: JsonValue | undefined) => {
  if (name.startsWith('mcp__')) return movedToBackground.exec(textOf(result))?.[1]

  if (!RuntimeType.isJsonObject(result)) return undefined

  const startedAgent = result.isAsync === true || result.status === 'async_launched'

  const task =
    name === 'Monitor' ? result.taskId : (result.backgroundTaskId ?? (startedAgent ? result.agentId : undefined))

  return RuntimeType.isString(task) ? task : undefined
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
  const calls = new Map<string, { readonly name: string; readonly use: ToolUse }>()
  /** The call each background task still at work came from; one whose end is never told stays. */
  const background = new Map<string, string>()
  let looksLeft = 0
  let workedAt: number | undefined

  const worked = (now: number) => {
    workedAt = now
    looksLeft = 0
  }

  const ended = (id: string, now: number) => {
    for (const [task, call] of background) {
      if (task !== id && call !== id) continue
      background.delete(task)
      // The agent has yet to act on what the task found.
      worked(now)
    }
  }

  const called = (id: string, name: string, input: JsonValue | undefined, now: number) => {
    // A Monitor runs a command as Bash does, beside the conversation.
    const use = toolUse(name === 'Monitor' ? 'Bash' : name, input)

    if (calls.size < maxTracked && id.length <= maxIdChars) calls.set(ownText(id), { name: ownText(name), use })

    if (isScriptCall(id)) return
    const code = RuntimeType.isJsonObject(input) ? input.code : undefined
    const asks = name === 'REPL' && RuntimeType.isString(code) && code.includes('mcp__kitman__ask')

    if (use === 'works' || asks || (use === 'looks' && looksLeft === 0)) worked(now)
    else if (use === 'looks') looksLeft -= 1

    if (use === 'waits' || use === 'polls') looksLeft = looksPerWait
  }

  const returned = (id: string, result: JsonValue | undefined, now: number) => {
    const call = calls.get(id)

    if (call === undefined) return
    calls.delete(id)

    if (call.name === 'TaskStop' && RuntimeType.isJsonObject(result) && RuntimeType.isString(result.task_id))
      ended(result.task_id, now)

    if (call.use !== 'works') return

    if (!isScriptCall(id)) worked(now)
    const task = backgroundTask(call.name, result)

    if (task !== undefined && background.size < maxTracked && task.length <= maxIdChars)
      background.set(ownText(task), ownText(id))
  }

  /** What the agent has running itself; a script's own calls are told only once the script has ended. */
  const running = () => [...calls].flatMap(([id, { use }]) => (isScriptCall(id) ? [] : [use]))

  return {
    saw: (line: JsonValue | undefined, now: number) => {
      if (!RuntimeType.isJsonObject(line)) return
      workedAt ??= now

      for (const [, id = ''] of notification(line)?.matchAll(endedTask) ?? []) ended(id, now)
      const content = RuntimeType.isJsonObject(line.message) ? line.message.content : undefined

      if (!Array.isArray(content)) return

      for (const block of content) {
        if (!RuntimeType.isJsonObject(block)) continue

        if (line.type === 'assistant' && block.type === 'tool_use') {
          if (RuntimeType.isString(block.id) && RuntimeType.isString(block.name))
            called(block.id, block.name, block.input, now)
        } else if (line.type === 'user' && block.type === 'tool_result' && RuntimeType.isString(block.tool_use_id))
          returned(block.tool_use_id, line.toolUseResult ?? block.content, now)
      }
    },
    /** Counts work the session's lines do not show, such as a subagent's. */
    worked,
    /** Whether something runs and all of it can only wait, with nothing at work in the background. */
    onlyWaits: () => {
      const uses = running()

      return uses.length > 0 && background.size === 0 && uses.every(use => use === 'waits')
    },
    /** Whether the agent did nothing for `millis` but wait and look again, or for longer beside work still running. */
    idleFor: (millis: number, now: number) => {
      const besideWork = background.size > 0 || running().includes('works')

      return workedAt !== undefined && now - workedAt >= millis * (besideWork ? patienceBesideWork : 1)
    }
  }
}
