import { describe, expect, test } from 'vitest'
import {
  redactedOutputTail,
  DurableSurfaceScanError,
  assertDurableSurfaceClean,
  classifyDurableSurfaceValue,
  assertRedactionWaiverAuthority,
  redactDurableSurface,
  scanDurableSurface,
  redactCredentials,
  redactResponseSurface,
  sha256Hex
} from './redaction'
import { secretPlaceholder, secretReference } from './secret'
import { mintStepCredential } from './step-brief'

describe('durable surface redaction policy', () => {
  test.each([
    ['secret', { clientSecret: 'never-store-this' }],
    ['credential', { authorization: 'Bearer abc.def.ghi' }],
    ['pii', { email: 'person@example.com' }],
    ['source', { sourceCode: 'const password = "x"' }],
    ['log', { rawTerminalLog: '2026-01-01 ERROR leaked' }],
    ['diff', { patch: 'diff --git a/a b/a' }],
    ['provider_payload', { providerWebhookPayload: { body: 'opaque' } }],
    ['url', { presignedUrl: 'https://storage.example/object?X-Amz-Signature=abc' }]
  ] as const)('classifies %s deterministically', (expected, value) => {
    const [field, fieldValue] = Object.entries(value)[0] ?? []

    if (field === undefined || fieldValue === undefined) throw new Error('Expected durable surface field')
    expect(classifyDurableSurfaceValue(field, fieldValue, { leavesKitman: true })).toBe(expected)
    expect(scanDurableSurface(value, 'surface', { leavesKitman: true }).findings[0]?.classification).toBe(expected)
  })

  test('keeps what its readers may read, and only a credential is refused wherever it sits', () => {
    const readable = {
      email: 'person@example.com',
      url: 'https://example.com/a',
      stdout: '2026-01-01T00:00:00Z ERROR failed',
      patch: 'diff --git a/a b/a',
      note: 'const value = 1\nuser: see http://example.com:8080/a'
    }

    expect(scanDurableSurface(readable).clean).toBe(true)

    for (const value of [
      { stdout: 'printed token=abc123' },
      { email: 'person@example.com token=abc123' },
      { note: 'person@example.com https://storage.example/object?signature=abc' },
      { downloadUrl: 'https://ada:hunter2@example.com/a' },
      { note: 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig' },
      { note: 'sent Bearer secret-token' },
      { note: 'Bearer 3f9a1c7e5b2d4f6a8c0e1b3d5f7a9c2e' }
    ])
      expect(scanDurableSurface(value).clean).toBe(false)
  })

  test('does not take prose about bearer tokens for a credential', () => {
    for (const note of [
      "It signs a heartbeat bearer with Kitman's real signer.",
      'LoopSafeText refuses credential-shaped text such as `Bearer x`.',
      'The API expects Bearer authentication.'
    ])
      expect(scanDurableSurface({ note }).clean).toBe(true)
  })

  test('does not take prose about tokens and passwords for a credential', () => {
    for (const note of [
      'The access token: kept on the host, never in the Output.',
      'Each harness login needs a password: the person signs in once.',
      'secret: rotated by the operator',
      'api key = whatever the provider issues'
    ])
      expect(scanDurableSurface({ note }).clean).toBe(true)
  })

  test('does not take well-formed placeholders and secret references for a credential', () => {
    for (const note of [
      'Set token=<your-token> in the harness login.',
      'Set token=${GITLAB_TOKEN} before you start.',
      'Set token: $GITLAB_TOKEN before you start.',
      'password = {{ HARNESS_PASSWORD }}',
      'api_key: YOUR_API_KEY',
      'token=[REDACTED:credential]',
      'token=runner-secret:GITLAB_TOKEN:env',
      'A token-shaped placeholder such as glpat-xxxxxxxxxxxxxxxxxxxx or ghp_XXXXXXXXXXXXXXXXXXXX.',
      'Use sk-ant-xxxxxxxxxxxx in the example.',
      'password: ********'
    ])
      expect(scanDurableSurface({ note }).clean).toBe(true)
  })

  test('does not take the references and login placeholders Kitman makes for a credential, wherever they stand', () => {
    const reference = secretReference('runner', 'pi-login-openai-codex')
    const copilotPlaceholder = secretPlaceholder('tid=1;exp=2;proxy-ep=proxy.githubcopilot.com;sku=x', reference)

    for (const note of [
      `token=${reference}`,
      `Bearer ${reference}`,
      `Set ${secretPlaceholder('sk-ant-oat01-AbCdEf123456GhIjKl', reference)} as the login.`,
      `Bearer ${secretPlaceholder('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', reference)}`,
      'password={{HARNESS_PASSWORD}}',
      'token={{TOKEN}}',
      'Bearer glpat-xxxxxxxxxxxxxxxx',
      'Bearer runner-secret:GITLAB_TOKEN:env',
      'Use <ghp_your_token> as the login.',
      'Keep the login at secret://runner/pi-login-openai-codex.',
      `token=${copilotPlaceholder}`,
      `Bearer ${copilotPlaceholder}`,
      `Use ${copilotPlaceholder} as the login.`,
      'Bearer sk-proj-********',
      'Use sk-ant-oat01-************ as the login.',
      'token=ghp_****',
      `Send Bearer ${reference}.`,
      `Send Bearer ${secretPlaceholder('sk-ant-oat01-AbCdEf123456GhIjKl', reference)}.`,
      `Send Bearer ${secretPlaceholder('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', reference)}, then retry.`,
      'Send Bearer glpat-xxxxxxxxxxxx.',
      'Send Bearer ${GITLAB_TOKEN}.',
      'Send Bearer {{TOKEN}}.',
      'Use <glpat-xxxxxxxxxxxx> as the login.',
      `api_key=${secretPlaceholder('sk-ant-oat01-AbCdEf123456GhIjKl', reference)}.`,
      'token={{TOKEN}}.'
    ]) {
      expect(scanDurableSurface({ note }).clean).toBe(true)
      expect(redactCredentials(note)).toBe(note)
    }

    expect(scanDurableSurface({ token: '${GITLAB_TOKEN}' }).clean).toBe(true)
    expect(scanDurableSurface({ token: copilotPlaceholder }).clean).toBe(true)
    expect(scanDurableSurface({ token: 'sk-ant-oat01-********' }).clean).toBe(true)
    expect(
      scanDurableSurface({ accessToken: secretPlaceholder('eyJhbGciOiJIUzI1NiJ9.e30.c2ln', reference) }).clean
    ).toBe(true)
    expect(scanDurableSurface({ password: reference }).clean).toBe(true)
  })

  test('does not take a secret reference written with placeholders for a credential', () => {
    for (const note of [
      'Bearer secret://<owner>/<name> references instead of values',
      'Bearer secret://team/<name> references instead of values',
      'token: `secret://<scope>/<NAME>` references instead of values',
      'api key=secret://team/${GITLAB_TOKEN_V2} references',
      'password: "secret://team/{{NAME}}" references',
      'Send Bearer secret://team/*.',
      'Bearer secret://team/… references instead of values',
      'Give a Step secret://team/${GITLAB_TOKEN_V2} references instead of values.',
      'token=secret://<team-id>/<secret-name2>',
      'Give a Step secret://team/ghp_Example123 references instead of values.',
      'Use `secret://team/glpat-Example123`, not its value.',
      'Give a Step secret://<workspace|team>/<NAME> references instead of values.',
      'token: secret://<workspace|team>/<NAME>'
    ]) {
      expect(scanDurableSurface({ note }).clean).toBe(true)
      expect(redactCredentials(note)).toBe(note)
    }

    expect(scanDurableSurface({ token: 'secret://team/<name>' }).clean).toBe(true)
  })

  test('takes a credential that only starts or ends like a placeholder for a credential', () => {
    for (const note of [
      'password=my_password123',
      'token=abc123changemeXYZ',
      'Found ghp_AbC123xxxxxxDeF456ghij in the log.',
      'Found gho_AbC123DeF456ghij in the log.',
      'Found ghu_AbC123DeF456ghij in the log.',
      'Found ghs_AbC123DeF456ghij in the log.',
      'Found ghr_AbC123DeF456ghij in the log.',
      'Use <ghp_AbC123dEf456GhI789jKl> as the login.',
      `token=${secretPlaceholder('x', secretReference('runner', 'a'))}AbC123`,
      `token=${secretPlaceholder('proxy-ep=p.example;x', secretReference('runner', 'a'))}AbC123`,
      'password=//AbCdEf123456GhIjKl7890',
      'api_key=//AbCdEf123456GhIjKl7890',
      'secret://AbCdEf123456GhIjKl7890',
      'secret://runner/a+AbCdEf123456GhIjKl7890',
      'secret://team/*AbCdEf123456GhIjKl7890',
      'Send Bearer secret://team/<name>AbC123def456',
      'token=secret://<owner>/AbC1+23def456',
      `secret://team/<${'aB'.repeat(13)}>`,
      'Found secret://team/x ghp_AbC123DeF456ghij in the log.',
      'Found secret://team/ghp_AbC123DeF456ghij+AbC123DeF456ghij in the log.',
      'Found secret://team/ghp_R8kq2LmZ7xTb4NcW9vYe3HdA6sPf1JuG0oQi in the log',
      'Found secret://team/ghp_R8kq2LmZ7xTb4NcW9vYe3HdA6sPf1JuG0oQi.',
      'Found secret://ghp_R8kq2LmZ7xTb4NcW9vYe3HdA6sPf1JuG0oQi/x in the log.',
      'Found ghp_AbC123****DeF456ghij in the log.',
      'Bearer sk-proj-AbC1****',
      'Found ghp_xxxxxxAbC123DeF456 in the log.',
      'Send Bearer glpat-xxxxxxAbC123.',
      'token={{TOKEN}}AbC123def456',
      'token=${GITLAB_TOKEN}AbC123def456',
      'token=<your-token>AbC123def456',
      'Send Bearer ${GITLAB_TOKEN}AbC123def456',
      'Send Bearer {{TOKEN}}AbC123def',
      `Send Bearer ${secretReference('runner', 'a')}+AbC123.`,
      `Send Bearer ${secretPlaceholder('eyJhbGciOiJIUzI1NiJ9.e30.c2ln', secretReference('runner', 'a'))}AbC123.`
    ]) {
      expect(scanDurableSurface({ note }).findings[0]).toMatchObject({ classification: 'credential' })
      expect(redactCredentials(note)).toContain('[REDACTED:credential]')
      expect(redactResponseSurface({ note })).toMatchObject({ note: expect.stringContaining('[REDACTED:credential]') })
    }

    for (const token of [
      'my_password123',
      'my-production-database-password',
      'your_api_key',
      'changeme',
      '${GITLAB_TOKEN}AbC123',
      'glpat-xxxxxxAbC123'
    ])
      expect(scanDurableSurface({ token }).clean).toBe(false)
  })

  test('says where a URL carries a credential', () => {
    const note = 'Cloned https://user:pw123@gitlab.example/x.git today.'
    const url = 'https://user:pw123@gitlab.example/x.git'
    const [found] = scanDurableSurface({ note }).findings

    expect(found).toMatchObject({
      rule: 'credential-url',
      span: { start: note.indexOf(url), end: note.indexOf(url) + url.length }
    })
  })

  test('still takes credential-shaped values after a credential word for a credential', () => {
    for (const note of [
      'token=abc123',
      'password: hunter2',
      'api_key="AKIAIOSFODNN7RQZLW2T"',
      'secret=wJalrXUtnFEMIK7MDENGbPxRfiCYzzKEY',
      'token: aB-cD_eF.gH-iJ_kL.mN-oP_qR'
    ])
      expect(scanDurableSurface({ note }).findings[0]).toMatchObject({ classification: 'credential' })
  })

  test('names the rule a value broke and where its credential sits, never the credential', () => {
    const note = 'Signed in with token=abc123 on the host.'
    const [found] = scanDurableSurface({ note }).findings

    expect(found).toMatchObject({
      path: 'surface.note',
      classification: 'credential',
      rule: 'credential-assignment',
      span: { start: note.indexOf('abc123'), end: note.indexOf('abc123') + 'abc123'.length }
    })
    expect(JSON.stringify(found)).not.toContain('abc123')
  })

  test.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    ['The quick brown fox jumps over the lazy dog', 'd7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592']
  ] as const)('matches SHA-256 standard vector for %j', (input, expected) => {
    expect(sha256Hex(input)).toBe(expected)
  })

  test('redacts a StepAttempt credential wherever it appears', () => {
    const credential = mintStepCredential('secret', {
      stepAttemptId: 'attempt-1',
      leaseId: 'lease-1',
      fencingToken: '1'
    })

    expect(JSON.stringify(redactDurableSurface({ note: `started with ${credential}` }).value)).not.toContain(credential)
  })

  test('reads no card or phone number in a UUID, but still a card number beside one and a UUID-valued token', () => {
    // The ids of two real Tasks whose Context Pack audit metadata was refused, failing every claim of their agent Step.
    const ids = ['01a14d9c-917e-72b1-9879-092590898245', '01a14da7-df43-74c5-9011-817594041338']

    for (const taskId of ids) {
      expect(scanDurableSurface({ taskId }).clean).toBe(true)
      expect(() => assertDurableSurfaceClean({ taskId, mode: 'implementation' }, 'audit.metadata')).not.toThrow()
      expect(scanDurableSurface({ branch: `kitman/SMK-951/${taskId}` }).clean).toBe(true)
    }

    expect(
      scanDurableSurface({ note: `card 4111 1111 1111 1111 for ${ids[0]}` }, 'surface', { leavesKitman: true })
        .findings[0]?.classification
    ).toBe('pii')
    expect(scanDurableSurface({ note: `token=${ids[1]}` }).findings[0]?.classification).toBe('credential')
  })

  test('preserves ordinary refs that contain sk fragments while redacting provider tokens', () => {
    const result = redactDurableSurface({
      ordinaryRef: 'kitman/plan-task-execution@1.0.0',
      providerToken: 'sk-secret-token123'
    })

    expect(result.value).toEqual({
      ordinaryRef: 'kitman/plan-task-execution@1.0.0',
      providerToken: '[REDACTED:credential]'
    })
  })

  test('redacts nested values monotonically and keeps only bounded evidence', () => {
    const input = {
      summary: 'safe summary',
      nested: { token: 'secret-token', note: 'a'.repeat(2000) },
      already: '[REDACTED:secret]'
    }

    const original = structuredClone(input)
    const result = redactDurableSurface(input)

    expect(input).toEqual(original)
    expect(result.value).toEqual({
      summary: 'safe summary',
      nested: {
        token: '[REDACTED:credential]',
        note: '[REDACTED:unknown]'
      },
      already: '[REDACTED:secret]'
    })
    expect(result.findings).toHaveLength(2)
    expect(result.findings.every(finding => finding.preview.length <= 160)).toBe(true)
    expect(result.findings.every(finding => /^[a-f0-9]{64}$/.test(finding.sha256))).toBe(true)
    expect(scanDurableSurface(result.value).clean).toBe(true)
    expect(JSON.stringify(result)).not.toContain('secret-token')
    expect(JSON.stringify(result)).not.toContain('a'.repeat(2000))
  })

  test('normalizes values that JSON cannot represent without throwing', () => {
    const result = redactDurableSurface({
      omitted: undefined,
      values: [undefined, Number.NaN, Number.POSITIVE_INFINITY]
    })

    expect(result.value).toEqual({
      values: [null, '[REDACTED:unknown]', '[REDACTED:unknown]']
    })
    expect(result.findings.map(finding => finding.rule)).toEqual(['non-finite-number', 'non-finite-number'])
  })

  test('redacts URLs found in unlabelled values and reports a deterministic corpus', () => {
    const result = redactDurableSurface({ nested: 'https://storage.example/object?signature=raw' })

    expect(result.value).toEqual({ nested: '[REDACTED:url]' })
    expect(result.findings[0]).toMatchObject({ path: 'surface.nested', classification: 'url', rule: 'credential-url' })

    const corpus = {
      credential: { authorization: 'Bearer abc.def.ghi' },
      source: { sourceCode: 'const value = 1' },
      path: { path: '/home/runner/.ssh/id_rsa' },
      provider: { providerWebhookPayload: { body: 'opaque' } }
    }

    expect(
      scanDurableSurface(corpus, 'surface', { leavesKitman: true }).findings.map(finding => finding.classification)
    ).toEqual(['credential', 'source', 'path', 'provider_payload'])
  })

  test('fails closed on unknown object values and reports bounded paths', () => {
    const result = scanDurableSurface({ value: new Date('2026-01-01') })
    expect(result.clean).toBe(false)
    expect(result.unknownFindings[0]?.path).toBe('surface.value')
    expect(() => assertDurableSurfaceClean({ value: new Date('2026-01-01') })).toThrow(DurableSurfaceScanError)
  })

  test('requires workspace owner or admin authority for waivers', () => {
    expect(() => assertRedactionWaiverAuthority('owner')).not.toThrow()
    expect(() => assertRedactionWaiverAuthority('admin')).not.toThrow()
    expect(() => assertRedactionWaiverAuthority('member')).toThrow('workspace owner or admin')
  })
})

describe('redactedOutputTail', () => {
  test('keeps the end of the output readable and redacts credentials in it', () => {
    expect(redactedOutputTail('FAIL src/a.test.ts\nGITHUB_TOKEN=ghp_abcdefghijklmnop at https://example.test')).toBe(
      'FAIL src/a.test.ts\nGITHUB_TOKEN[REDACTED:credential] at https://example.test'
    )
    expect(redactedOutputTail('x'.repeat(10) + 'tail', 4)).toBe('tail')
  })
})
