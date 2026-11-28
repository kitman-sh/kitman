/** A local agent harness the TUI can launch and wire to Kitman MCP. */
export type LaunchProfile = {
  readonly id: 'opencode' | 'claude-code' | 'codex' | 'pi'
  readonly name: string
  readonly command: string
  /** Whether launching (`invocation`) and Kitman MCP setup (`mcp`) were verified against the harness's own docs. */
  readonly verification: { readonly invocation: 'verified' | 'unverified'; readonly mcp: 'verified' | 'unverified' }
}

const BuiltInLaunchProfiles: readonly LaunchProfile[] = [
  { id: 'opencode', name: 'OpenCode', command: 'opencode', verification: { invocation: 'verified', mcp: 'verified' } },
  {
    id: 'claude-code',
    name: 'Claude Code',
    command: 'claude',
    verification: { invocation: 'verified', mcp: 'verified' }
  },
  { id: 'codex', name: 'Codex', command: 'codex', verification: { invocation: 'verified', mcp: 'verified' } },
  { id: 'pi', name: 'Pi', command: 'pi', verification: { invocation: 'unverified', mcp: 'unverified' } }
]

export function listBuiltInLaunchProfiles(): readonly LaunchProfile[] {
  return BuiltInLaunchProfiles
}
