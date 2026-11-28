import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createNavigationPolicy,
  parseWebsiteUrl,
  resolveAllowedNavigation,
  resolveDownloadUrl,
  UrlPolicyError,
} from '../src/policy/url-policy.js'

test('website URLs accept http(s) and preserve the supplied path', () => {
  const url = parseWebsiteUrl('https://example.test/app?mode=demo')
  assert.equal(url.href, 'https://example.test/app?mode=demo')
  assert.throws(() => parseWebsiteUrl('javascript:alert(1)'), UrlPolicyError)
  assert.throws(() => parseWebsiteUrl('https://user:secret@example.test'), UrlPolicyError)
})

test('navigation permits same-origin paths and exact origins named in the brief', () => {
  const startUrl = parseWebsiteUrl('https://example.test/app')
  const policy = createNavigationPolicy(startUrl, 'Complete checkout at https://payments.test/checkout')
  assert.equal(resolveAllowedNavigation('/account', startUrl.href, policy).href, 'https://example.test/account')
  assert.equal(
    resolveAllowedNavigation('https://payments.test/checkout', startUrl.href, policy).origin,
    'https://payments.test',
  )
  assert.throws(() => resolveAllowedNavigation('https://unknown.test', startUrl.href, policy), UrlPolicyError)
})

test('navigation rejects subdomains even if mentioned in the brief', () => {
  const startUrl = parseWebsiteUrl('https://example.test')
  const policy = createNavigationPolicy(startUrl, 'Visit https://shop.example.test')
  assert.throws(() => resolveAllowedNavigation('https://shop.example.test', startUrl.href, policy), /subdomains/)
})

test('download URLs can be external without relaxing navigation origin or URL restrictions', () => {
  const startUrl = parseWebsiteUrl('https://example.test')
  const policy = createNavigationPolicy(startUrl)
  assert.equal(resolveDownloadUrl('https://files.test/report.zip', startUrl.href, policy).origin, 'https://files.test')
  assert.throws(() => resolveAllowedNavigation('https://files.test/report.zip', startUrl.href, policy), /outside the origins/)
  assert.throws(() => resolveDownloadUrl('javascript:alert(1)', startUrl.href, policy), UrlPolicyError)
  assert.throws(() => resolveDownloadUrl('https://user:pass@files.test/report.zip', startUrl.href, policy), UrlPolicyError)
  assert.throws(() => resolveDownloadUrl('https://shop.example.test/report.zip', startUrl.href, policy), /subdomains/)
})

test('explicit allowed origins are validated and restricted to exact origins', () => {
  const startUrl = parseWebsiteUrl('https://example.test')
  const policy = createNavigationPolicy(startUrl, '', ['https://payments.test'])
  assert.equal(resolveAllowedNavigation('https://payments.test/checkout', startUrl.href, policy).origin, 'https://payments.test')
  assert.throws(() => resolveAllowedNavigation('https://shop.payments.test', startUrl.href, policy), UrlPolicyError)
  assert.throws(() => createNavigationPolicy(startUrl, '', ['javascript:alert(1)']), UrlPolicyError)
  assert.throws(() => createNavigationPolicy(startUrl, '', ['https://payments.test/path']), UrlPolicyError)
})
