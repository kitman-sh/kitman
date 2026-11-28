import { defineKit } from '@kitman-sh/sdk/loop'

export default defineKit({
  setup: {
    mcpServers: [{ name: 'kitman', policy: 'required', transport: { kind: 'stdio', command: 'kitman', args: ['mcp'] } }]
  }
})
