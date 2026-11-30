import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Schema from 'effect/Schema'
import { type Rpc, RpcSchema } from 'effect/rpc'
import { ProgramRpcs } from './runner-group'

/** A procedure's payload, success and error as a bundle encodes and decodes them; a stream's are its elements'. */
const wireDocuments = (rpc: Pick<Rpc.AnyWithProps, 'payloadSchema' | 'successSchema' | 'errorSchema'>) => {
  const stream = RpcSchema.isStreamSchema(rpc.successSchema) ? rpc.successSchema : undefined

  return {
    payload: Schema.toJsonSchemaDocument(rpc.payloadSchema),
    success: Schema.toJsonSchemaDocument(stream?.success ?? rpc.successSchema),
    error: Schema.toJsonSchemaDocument(stream?.error ?? rpc.errorSchema)
  }
}

const protocolOne = decodeJsonStringSync(readFileSync(new URL('./runner-protocol-1.json', import.meta.url), 'utf8'))

describe('Runner RPC protocol 1', () => {
  it('serves every recorded procedure with the schemas a protocol-1 bundle was built against', () => {
    const served = new Map([...ProgramRpcs.requests].map(([tag, rpc]) => [tag, wireDocuments(rpc)]))
    const recorded = RuntimeType.isJsonObject(protocolOne) ? Object.keys(protocolOne) : []

    expect(recorded).toHaveLength(27)
    expect(Object.fromEntries(recorded.map(tag => [tag, served.get(tag)]))).toEqual(protocolOne)
  })
})
