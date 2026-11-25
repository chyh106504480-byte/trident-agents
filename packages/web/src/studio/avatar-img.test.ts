import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { portraitImgAttrs } from './avatar-img.ts'

test('portrait images are not natively draggable', () => {
  assert.equal(portraitImgAttrs.draggable, false)
})

test('the stylesheet keeps portraits from stealing pointer events or being selected', () => {
  const css = readFileSync(new URL('./studio.css', import.meta.url), 'utf8')
  assert.match(css, /\.orb img[^{]*\{[^}]*-webkit-user-drag:\s*none/)
  assert.match(css, /\.ef-inner img[^{]*\{[^}]*pointer-events:\s*none/)
  assert.match(css, /\.ef-thumb\{[^}]*touch-action:\s*none/)
})
