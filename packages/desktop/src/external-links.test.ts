/**
 * Unit tests for the window-boundary link filter.
 *
 * The point of the filter is that a scheme comparison must run on a parsed URL:
 * a prefix check would let a malformed `http:` through, and trusting any
 * scheme at all would let `file:` or a custom handler launch a local program.
 */
import './hub-identity.test.js'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isSafeExternalUrl } from './external-links.js'

describe('isSafeExternalUrl', () => {
  it('allows the schemes a browser or mail handler owns', () => {
    for (const url of [
      'http://example.com',
      'https://example.com/path?q=1',
      'mailto:someone@example.com',
    ]) {
      assert.equal(isSafeExternalUrl(url), true, url)
    }
  })

  it('normalizes the scheme case before comparing', () => {
    assert.equal(isSafeExternalUrl('HTTP://example.com'), true)
    assert.equal(isSafeExternalUrl('MAILTO:someone@example.com'), true)
  })

  it('refuses local files and executable schemes', () => {
    for (const url of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'JavaScript:alert(1)',
      'data:text/html,<h1>hi</h1>',
      'vscode://file/tmp/evil',
    ]) {
      assert.equal(isSafeExternalUrl(url), false, url)
    }
  })

  it('refuses strings that are not absolute URLs', () => {
    for (const url of ['example.com', 'not a url', '', 'http:']) {
      assert.equal(isSafeExternalUrl(url), false, url)
    }
  })

  it('does not let a scheme that merely starts like http through', () => {
    assert.equal(isSafeExternalUrl('httpx://example.com'), false)
  })
})
