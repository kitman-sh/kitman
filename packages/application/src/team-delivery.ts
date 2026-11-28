import type { DeliveryMode } from '@kitman/core'
import { teamDeliverySettings } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** How a Team delivers; a Team with no delivery settings is gated. */
export const teamDelivery = (
  tx: Pick<Transaction, 'select'>,
  team: { readonly teamId: string; readonly workspaceId: string }
): Effect.Effect<DeliveryMode, Error> =>
  Effect.map(
    tx
      .select({ delivery: teamDeliverySettings.delivery })
      .from(teamDeliverySettings)
      .where(and(eq(teamDeliverySettings.teamId, team.teamId), eq(teamDeliverySettings.workspaceId, team.workspaceId)))
      .limit(1),
    ([settings]) => settings?.delivery ?? 'gated'
  )
