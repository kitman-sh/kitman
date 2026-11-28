import { homedir } from 'node:os'

export const claudeSettings = JSON.stringify({
  skipDangerousModePermissionPrompt: true,
  claudeMdExcludes: [`${homedir()}/.claude/**`, `${homedir()}/CLAUDE*.md`],
  skillOverrides: { 'plugin-authoring': 'off' }
})

/** The tools a Claude Code Step that keeps its own tools gets with no capabilities and no listed skills. */
export const claudeTools = 'Bash,Read,Edit,Write,Grep,Glob,Monitor,TaskStop,REPL'
