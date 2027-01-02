import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as Schema from 'effect/Schema'
import { type Rpc, RpcSchema } from 'effect/rpc'
import { HeldWorkProtocolVersions, ProgramRpcs, RunnerRpcProtocolVersion } from './runner-group'

/** A procedure's payload, success and error as a bundle encodes and decodes them; a stream's are its elements'. */
const wireDocuments = (rpc: Pick<Rpc.AnyWithProps, 'payloadSchema' | 'successSchema' | 'errorSchema'>) => {
  const stream = RpcSchema.isStreamSchema(rpc.successSchema) ? rpc.successSchema : undefined

  return {
    payload: Schema.toJsonSchemaDocument(rpc.payloadSchema),
    success: Schema.toJsonSchemaDocument(stream?.success ?? rpc.successSchema),
    error: Schema.toJsonSchemaDocument(stream?.error ?? rpc.errorSchema)
  }
}

const protocolSeven = decodeJsonStringSync(readFileSync(new URL('./runner-protocol-7.json', import.meta.url), 'utf8'))

describe('Runner RPC protocol 7', () => {
  it('serves exactly the recorded program procedures, PutDecisionQuestion included, with their recorded schemas', () => {
    const served = Object.fromEntries([...ProgramRpcs.requests].map(([tag, rpc]) => [tag, wireDocuments(rpc)]))

    expect(RunnerRpcProtocolVersion).toBe(7)
    expect(Object.keys(served)).toContain('PutDecisionQuestion')
    expect(served.PutDecisionQuestion?.payload.schema).toMatchObject({
      properties: { pm: expect.any(Object) }
    })
    expect(served).toEqual(protocolSeven)
  })

  it('still lets a Runner on protocol 5 or 6 finish the work it holds', () => {
    expect(HeldWorkProtocolVersions).toEqual([5, 6])
  })
})
