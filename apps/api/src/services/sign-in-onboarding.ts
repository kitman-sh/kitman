import { currentDate } from '@kitman/core/time'
import { users } from '@kitman/db'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { BetterAuthService, SignInOnboardingSlot, type SignedInUser } from '../auth/auth'
import { organizationCall } from '../auth/organization'
import type { ActorContext } from '../auth/actor-context'
import { toApiError } from '../http-error'
import { Db } from '../infra/db'
import { WorkspaceService } from './workspace.service'

const personalWorkspaceName = (user: SignedInUser) =>
  (user.name.trim() || user.email.split('@')[0] || user.email).slice(0, 120)

/**
 * On every sign-in, joins the person to each Workspace that invited their verified email. On the first, a person
 * nobody invited gets a personal Workspace instead (ADR-0065).
 */
export const SignInOnboardingLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const slot = yield* SignInOnboardingSlot
    const run = Effect.runPromiseWith(yield* Effect.context<never>())
    const { auth } = yield* BetterAuthService
    const workspaces = yield* WorkspaceService
    const db = yield* Db

    const acceptInvitations = (user: SignedInUser) =>
      Effect.gen(function* () {
        if (!user.emailVerified) return 0

        const now = yield* currentDate
        const invitations = yield* organizationCall(auth, adapter => adapter.listUserInvitations(user.email))
        let accepted = 0

        for (const invitation of invitations) {
          if (invitation.status !== 'pending' || invitation.expiresAt <= now) continue

          const claimed = yield* organizationCall(auth, adapter =>
            adapter.updateInvitation({ invitationId: invitation.id, status: 'accepted', fromStatus: 'pending' })
          )

          if (!claimed) continue

          yield* Effect.gen(function* () {
            const membership = yield* organizationCall(auth, adapter =>
              adapter.checkMembership({ userId: user.id, organizationId: invitation.organizationId })
            )

            if (membership) return

            yield* organizationCall(auth, adapter =>
              adapter.createMember({
                organizationId: invitation.organizationId,
                userId: user.id,
                role: invitation.role ?? 'member',
                createdAt: now
              })
            )
          }).pipe(
            Effect.tapError(() =>
              organizationCall(auth, adapter =>
                adapter.updateInvitation({ invitationId: invitation.id, status: 'pending', fromStatus: 'accepted' })
              ).pipe(Effect.ignore)
            )
          )

          accepted += 1
        }

        return accepted
      })

    const firstSignIn = (user: SignedInUser) =>
      Effect.gen(function* () {
        if ((yield* acceptInvitations(user)) > 0) return

        const actor: ActorContext = {
          actorType: 'human',
          actorId: user.id,
          userId: user.id,
          credentialType: 'human_session'
        }

        yield* workspaces.create(actor, { name: personalWorkspaceName(user) }, new Headers())
      })

    const signIn = (userId: string) =>
      Effect.gen(function* () {
        const [user] = yield* db
          .select({ id: users.id, email: users.email, emailVerified: users.emailVerified, name: users.name })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .pipe(Effect.mapError(toApiError))

        if (user !== undefined) yield* acceptInvitations(user)
      })

    slot.current = {
      firstSignIn: user => run(firstSignIn(user)),
      signIn: userId => run(signIn(userId))
    }
  })
)
