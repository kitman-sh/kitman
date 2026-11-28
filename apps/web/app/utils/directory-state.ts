import { BrowserRequestError, errorStatus } from './browser-request'

export type DirectoryReadState = 'loading' | 'available' | 'empty' | 'forbidden' | 'failed'

export function directoryReadState(input: {
  readonly isPending: boolean
  readonly data: readonly unknown[] | undefined
  readonly error: unknown
}): DirectoryReadState {
  if (input.isPending) return 'loading'

  if (input.error !== null && input.error !== undefined) {
    return directoryErrorKind(input.error) === 'forbidden' ? 'forbidden' : 'failed'
  }

  if (input.data === undefined) return 'loading'

  return input.data.length === 0 ? 'empty' : 'available'
}

export function directoryErrorKind<ErrorType>(error: ErrorType): 'forbidden' | 'failed' {
  if (error instanceof BrowserRequestError && error.kind === 'forbidden') return 'forbidden'

  if (errorStatus(error) === 403) return 'forbidden'

  return 'failed'
}

export function shouldRejectSelectedDirectoryItem(
  state: DirectoryReadState,
  items: readonly { readonly id: string }[] | undefined,
  selectedId: string
) {
  return state === 'available' && !items?.some(item => item.id === selectedId)
}

export function directoryReadMessage(state: DirectoryReadState, subject: 'workspace' | 'team') {
  const noun = subject === 'workspace' ? 'workspace directory' : 'team directory'

  switch (state) {
    case 'loading':
      return `Loading ${noun}…`
    case 'empty':
      return subject === 'workspace'
        ? 'You are not a member of any Workspace yet. Name one to start; you can invite others to it later.'
        : 'No teams are available in this workspace.'
    case 'forbidden':
      return `This session cannot read the ${noun}. The current scope is preserved; no empty state is inferred.`
    case 'failed':
      return `The ${noun} could not be read. Counts and dependent data remain unknown until it recovers.`
    case 'available':
      return ''
  }
}
