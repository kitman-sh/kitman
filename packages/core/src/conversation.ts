import * as Schema from 'effect/Schema'

/** What a converse Step's write must be about: a Vision, a Mission, or a Run. */
export const ConversationGrantSubject = Schema.Union([
  Schema.Struct({ vision: Schema.String }),
  Schema.Struct({ mission: Schema.String }),
  Schema.Struct({ run: Schema.String })
])

export type ConversationGrantSubject = typeof ConversationGrantSubject.Type

/** A write a converse Step lets its session make: the operation, as Code Mode names it, about one subject. */
export const ConversationGrant = Schema.Struct({ operation: Schema.String, subject: ConversationGrantSubject })

export type ConversationGrant = typeof ConversationGrant.Type

/** A grant as a Step's request and Kitman carry it: `<operation> <vision|mission|run>:<id>`. */
export const encodeConversationGrant = (grant: ConversationGrant) => {
  const [kind, id] =
    'vision' in grant.subject
      ? ['vision', grant.subject.vision]
      : 'mission' in grant.subject
        ? ['mission', grant.subject.mission]
        : ['run', grant.subject.run]

  return `${grant.operation} ${kind}:${id}`
}

/** The grant an encoded one names; one naming no subject, as a bare operation does, grants nothing. */
export const decodeConversationGrant = (encoded: string): ConversationGrant | undefined => {
  const match = /^(\S+) (vision|mission|run):(\S+)$/u.exec(encoded)
  const [, operation, kind, id] = match ?? []

  if (operation === undefined || id === undefined) return undefined

  switch (kind) {
    case 'vision':
      return { operation, subject: { vision: id } }
    case 'mission':
      return { operation, subject: { mission: id } }
    case 'run':
      return { operation, subject: { run: id } }
    default:
      return undefined
  }
}

const sameSubject = (left: ConversationGrantSubject, right: ConversationGrantSubject) =>
  ('vision' in left && 'vision' in right && left.vision === right.vision) ||
  ('mission' in left && 'mission' in right && left.mission === right.mission) ||
  ('run' in left && 'run' in right && left.run === right.run)

/** Whether one of `grants` lets the session make `operation` about `subject`; a write about no subject is never granted. */
export const conversationGrantAllows = (
  grants: readonly ConversationGrant[],
  operation: string,
  subject: ConversationGrantSubject | undefined
) => subject !== undefined && grants.some(grant => grant.operation === operation && sameSubject(grant.subject, subject))
