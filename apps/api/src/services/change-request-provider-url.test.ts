import { describe, expect, test } from 'vitest'
import { assertChangeRequestProviderPath } from './change-request-provider-url'

const baseInput = {
  provider: 'gitlab' as const,
  owner: 'acme/kitman',
  repositoryName: 'platform',
  pathname: '/acme/kitman/platform/-/merge_requests/7',
  externalId: '7',
  errorSubject: 'ChangeRequest' as const
}

describe('assertChangeRequestProviderPath', () => {
  test.each([
    { provider: 'github' as const, pathname: '/acme/kitman/platform/pull/7' },
    { provider: 'gitlab' as const, pathname: '/acme/kitman/platform/-/merge_requests/7' },
    { provider: 'gitlab' as const, pathname: '/acme/kitman/platform/merge_requests/7' }
  ])('accepts $provider provider paths', input => {
    expect(() => assertChangeRequestProviderPath({ ...baseInput, ...input })).not.toThrow()
  })

  test.each([
    {
      name: 'malformed percent encoding',
      input: { pathname: '/acme/kitman/platform/%E0%A4%A/merge_requests/7' },
      message: 'ChangeRequest URL path must be valid percent-encoding'
    },
    {
      name: 'owner mismatch',
      input: { pathname: '/other/kitman/platform/-/merge_requests/7' },
      message: 'ChangeRequest URL path must match provider owner and repository'
    },
    {
      name: 'repository mismatch',
      input: { pathname: '/acme/kitman/other/-/merge_requests/7' },
      message: 'ChangeRequest URL path must match provider owner and repository'
    },
    {
      name: 'marker mismatch',
      input: { pathname: '/acme/kitman/platform/pull/7' },
      message: 'ChangeRequest URL path must be a provider change request URL'
    },
    {
      name: 'external ID mismatch',
      input: { pathname: '/acme/kitman/platform/-/merge_requests/8' },
      message: 'ChangeRequest URL path must match provider external ID'
    }
  ])('rejects $name', ({ input, message }) => {
    expect(() => assertChangeRequestProviderPath({ ...baseInput, ...input })).toThrow(message)
  })

  test('preserves the caller-specific error subject', () => {
    expect(() =>
      assertChangeRequestProviderPath({
        ...baseInput,
        pathname: '/other/platform/-/merge_requests/7',
        errorSubject: 'Provider ChangeRequest'
      })
    ).toThrow('Provider ChangeRequest URL path must match provider owner and repository')
  })

  test('preserves exact repository matching around the .git suffix', () => {
    expect(() =>
      assertChangeRequestProviderPath({
        ...baseInput,
        pathname: '/acme/kitman/platform.git/-/merge_requests/7'
      })
    ).toThrow('ChangeRequest URL path must match provider owner and repository')
  })
})
