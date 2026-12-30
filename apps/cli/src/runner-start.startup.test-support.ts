import { RunnerRpcError } from '@kitman/live/rpc/runner'

export const protocolRefused = new RunnerRpcError({
  code: 'client_protocol_outdated',
  message: 'Install the Kitman that speaks protocol 6.',
  status: 426
})

export const outdated = (route: string) =>
  route === 'POST /v1/runners/runner-1/heartbeat'
    ? Response.json(
        { error: { code: 'client_protocol_outdated', message: 'Install the Kitman that speaks protocol 6.' } },
        { status: 426 }
      )
    : undefined

export const containers = [
  { where: 'on a host', inContainer: false },
  { where: 'in a container', inContainer: true }
] as const
