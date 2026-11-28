import * as RuntimeType from '@kitman/core/runtime-type'

function cliErrorCode<ErrorType, StatusType>(error: ErrorType, status: StatusType) {
  if (RuntimeType.isObject(error) && error !== null && 'code' in error && RuntimeType.isString(error.code))
    return error.code

  if (status === 501) return 'CAPABILITY_UNSUPPORTED'

  if (RuntimeType.isNumber(status) && status >= 500) return 'INTERNAL_ERROR'

  return 'CLI_ERROR'
}

function cliErrorMessage<ErrorType>(error: ErrorType) {
  let message: string

  if (
    RuntimeType.isObject(error) &&
    error !== null &&
    'responseMessage' in error &&
    RuntimeType.isString(error.responseMessage)
  )
    message = error.responseMessage
  else if (error instanceof Error) message = error.message
  else message = String(error)

  return message.replace(/\s+/g, ' ').trim().slice(0, 500)
}

/** The `--json` error envelope: stable fields scripts can branch on. */
export function cliErrorJson<ErrorType>(error: ErrorType) {
  const field = (key: string) =>
    RuntimeType.isObject(error) && error !== null && key in error
      ? Object.getOwnPropertyDescriptor(error, key)?.value
      : undefined

  const status = field('status')
  const code = cliErrorCode(error, status)
  const retryable = field('retryable')
  const requestId = field('requestId')
  const details = field('details')
  const retryAfterSeconds = field('retryAfterSeconds')
  const currentResourceVersion = field('currentResourceVersion')

  return {
    error: {
      contractVersion: 'run.v1',
      code,
      message: cliErrorMessage(error),
      retryable: RuntimeType.isBoolean(retryable) ? retryable : code === 'DURABILITY_UNAVAILABLE',
      ...(RuntimeType.isString(requestId) ? { requestId } : undefined),
      ...(details === undefined ? undefined : { details }),
      ...(RuntimeType.isNumber(retryAfterSeconds) ? { retryAfterSeconds } : undefined),
      ...(RuntimeType.isNumber(currentResourceVersion) ? { currentResourceVersion } : undefined)
    }
  }
}

/** The line a failed command prints without `--json`. */
export const cliErrorLine = <ErrorType>(error: ErrorType) => (error instanceof Error ? error.message : String(error))
