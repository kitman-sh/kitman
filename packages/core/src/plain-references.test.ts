import { expect, test } from 'vitest'
import { withoutReferences } from './plain-references'

const id = '01a2a6a8-481c-7652-afc6-c51edebaf93f'

const commit = '9f1c2d3e4b5a69788796a5b4c3d2e1f00f1e2d3c'

const url = 'https://gitlab.com/acme/app/-/merge_requests/482'

test.each([
  [`Build ${id} for Task ${id} ended failed: the check failed.`, 'Build ended failed: the check failed.'],
  [`Merged at ${commit}. Release it now?`, 'Merged. Release it now?'],
  [`Merged at ${commit}, but its Release gate failed`, 'Merged, but its Release gate failed'],
  [
    `Nobody has approved ${commit}, KIT-12. Have Kitman review it?`,
    'Nobody has approved the commit, KIT-12. Have Kitman review it?'
  ],
  [`The ChangeRequest ${url} is open`, 'The ChangeRequest is open'],
  [
    `The ChangeRequest for KIT-12 (${url}) conflicts with kitman/${id}/integration. Rebuild KIT-12?`,
    'The ChangeRequest for KIT-12 conflicts with the branch. Rebuild KIT-12?'
  ],
  [
    `merge:${id}:main is still held by Run ${id} of build. Take it over?`,
    'The resource is still held by Run of build. Take it over?'
  ],
  [`Is it in ${id}/notes.md?`, 'Is it in the path?'],
  [`Use [the design](${url}) or ${url}?`, 'Use the design or the link?'],
  [`Keep "${id}" in /tmp/${id}/notes.md?`, 'Keep in the path?'],
  [`Which page?\n\nSee ${url}.`, 'Which page?\n\nSee the link.'],
  [`Which of ${commit} or ${commit} is right?`, 'Which of the commits is right?'],
  [`Delete ${id}, ${id} and "${id}"?`, 'Delete the items?'],
  [`Open ${url}, ${url}, or ${url}?`, 'Open the links?'],
  [`Which Task (${id}, ${id})?`, 'Which Task?'],
  [`Tasks ${id} and ${id} are blocked`, 'Tasks are blocked'],
  [`Use branch feature/${id}?`, 'Use branch?'],
  [`Merged  at \t ${commit}`, 'Merged']
])('reads %s without its references', (text, plain) => {
  expect(withoutReferences(text)).toBe(plain)
})

test.each([
  'Release 1.24.0 of KIT-1104 with 1234567 rows?',
  'Is feature/x the CI/CD branch, or `main`?',
  'the "facade" of acme:web',
  'Use #1e293bcc for the overlay?'
])('leaves %s as it is', text => {
  expect(withoutReferences(text)).toBe(text)
})
