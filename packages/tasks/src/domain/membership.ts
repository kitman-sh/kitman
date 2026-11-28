import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import type { UserId } from './ids'
import type { Visibility } from './team'

export class LastMember extends Schema.TaggedError<LastMember>()('LastMember', { id: Schema.String }) {
  override get message() {
    return 'The last member of a private Project or Initiative cannot leave it'
  }
}

/** Who a Project or Initiative shows to. */
type Membership = { readonly visibility: Visibility; readonly memberIds: readonly UserId[] }

/** Whoever makes it private stays able to see it. */
export const withVisibility = (shared: Membership, visibility: Visibility, by: UserId): Membership => ({
  visibility,
  memberIds: visibility === 'private' && !shared.memberIds.includes(by) ? [...shared.memberIds, by] : shared.memberIds
})

export const membersWithout = (shared: Membership & { readonly id: string }, userId: UserId) => {
  const memberIds = shared.memberIds.filter(memberId => memberId !== userId)

  return shared.visibility === 'private' && memberIds.length === 0 && shared.memberIds.length > 0
    ? Result.fail(new LastMember({ id: shared.id }))
    : Result.succeed(memberIds)
}
