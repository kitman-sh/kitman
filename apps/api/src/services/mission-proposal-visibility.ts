import { proposals } from '@kitman/db'
import { readableVision, type TeamReaderValue } from '@kitman/db/team-reader'
import { ne, or } from 'drizzle-orm'

/** Holds unless the Proposal proposes a Mission for a Vision the reader cannot see. */
export const readableMissionProposal = (reader: TeamReaderValue | undefined) => {
  const readable = readableVision(proposals.targetId, reader)

  return readable === undefined ? undefined : or(ne(proposals.targetType, 'mission'), readable)
}
