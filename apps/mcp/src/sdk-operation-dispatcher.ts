import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { KitmanClient } from '@kitman-sh/sdk'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import { publicOperationDescriptorByName, type KitmanOperationDescriptor } from '@kitman-sh/sdk/operations'
import * as Effect from 'effect/Effect'
import { McpToolInputError } from './result'

type SdkOperationError = KitmanClientError | McpToolInputError

type SdkOperationDispatcher = (operationName: string, args: JsonObject) => Effect.Effect<JsonValue, SdkOperationError>

export function createSdkOperationDispatcher(client: KitmanClient): SdkOperationDispatcher {
  return (operationName, args) => dispatchSdkOperation(client, operationName, args)
}

export const dispatchSdkOperation = Effect.fn('dispatchSdkOperation')(function* (
  client: KitmanClient,
  operationName: string,
  args: JsonObject
) {
  const descriptor = publicOperationDescriptorByName.get(operationName)

  if (descriptor === undefined)
    return yield* new McpToolInputError({ message: `Unknown Kitman SDK operation ${operationName}` })

  const parameters = yield* sdkParameters(descriptor, args)
  const method = methodValue(client, descriptor.sdk.method)

  if (method === undefined)
    return yield* new McpToolInputError({ message: `KitmanClient method ${descriptor.sdk.method} is unavailable.` })

  const output = yield* Effect.tryPromise({
    try: () => Promise.resolve(method.apply(client, parameters)),
    catch: error =>
      error instanceof KitmanClientError
        ? error
        : new McpToolInputError({
            message: error instanceof Error ? error.message : `${descriptor.name} failed.`
          })
  })

  return yield* Effect.try({
    try: () => RuntimeType.toJsonValue(output),
    catch: () => new McpToolInputError({ message: `${descriptor.name} returned a non-JSON result.` })
  })
})

function sdkParameters(descriptor: KitmanOperationDescriptor, args: JsonObject) {
  const parameters: (JsonValue | undefined)[] = []

  for (const parameter of descriptor.sdk.parameters) {
    const value = args[parameter.name]

    if (value === undefined && parameter.required)
      return Effect.fail(
        new McpToolInputError({ message: `${descriptor.name} input is missing required field ${parameter.name}.` })
      )

    parameters.push(value)
  }

  return Effect.succeed(parameters)
}

function methodValue(client: KitmanClient, methodName: string) {
  const value =
    Object.getOwnPropertyDescriptor(client, methodName)?.value ??
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(client), methodName)?.value

  return RuntimeType.isFunction(value) ? value : undefined
}
