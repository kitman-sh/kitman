import { kitRecords, kits } from '@kitman/db'
import { and, eq, inArray } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import type { Transaction } from './program-journal'

type Reader = KitmanDbValue | Transaction

/** The name of the Kit that owns each of these records of `kind`, by record id. */
export const kitOwners = (db: Reader, kind: 'schedule', recordIds: readonly string[]) =>
  Effect.gen(function* () {
    if (recordIds.length === 0) return new Map<string, string>()

    const records = yield* db
      .select({ recordId: kitRecords.recordId, kitId: kitRecords.kitId })
      .from(kitRecords)
      .where(and(eq(kitRecords.kind, kind), inArray(kitRecords.recordId, [...new Set(recordIds)])))

    const owners =
      records.length === 0
        ? []
        : yield* db
            .select({ id: kits.id, name: kits.name })
            .from(kits)
            .where(inArray(kits.id, [...new Set(records.map(record => record.kitId))]))

    return new Map(
      records.flatMap(record => {
        const name = owners.find(owner => owner.id === record.kitId)?.name

        return name === undefined ? [] : [[record.recordId, name] as const]
      })
    )
  })
