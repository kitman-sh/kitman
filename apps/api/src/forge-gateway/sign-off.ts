import type { Commit, CommitSignature } from 'forges'

const signOffLine = /^signed-off-by:[^<\n]*<([^<>\n]+)>\s*$/gimu

const emailOf = (signature: CommitSignature | undefined) => signature?.email?.trim().toLowerCase()

/** Whether the commit's author or committer signed it off; a merge needs no sign-off, as DCO checks skip it. */
export const isSignedOff = ({ message, author, committer, parents }: Commit) => {
  if (parents.length > 1) return true

  const signers = [...message.matchAll(signOffLine)].map(([, email]) => email?.trim().toLowerCase())
  const owners = [emailOf(author), emailOf(committer)].filter(email => email !== undefined)

  return owners.length === 0 ? signers.length > 0 : owners.some(email => signers.includes(email))
}
