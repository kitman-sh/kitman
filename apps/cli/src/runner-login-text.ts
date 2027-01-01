import type { RunnerLoginKind } from '@kitman/core'

export const loginKindNames: Record<RunnerLoginKind, string> = {
  setup_token: 'a setup token',
  normal: 'a normal login'
}

export const howToRevokeLogin =
  'The login still works until you revoke it at Anthropic: on claude.ai, open Settings > Account and log it out under "Where you\'re logged in". If it is not there, delete it under Settings > Claude Code.'

export const howToRevokeCodexLogin =
  'The login still works until you revoke it at OpenAI: on chatgpt.com, open Settings > Security and log out that session (or log out everywhere).'
