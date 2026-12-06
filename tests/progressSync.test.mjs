// Unit tests for utils/progressSync.js (the same file as in the patch).
// Run with: node --test "tests/*.test.mjs"
import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldUpdatePausedPlayerTime } from '../utils/progressSync.js'

const base = {
  isMediaOpenInPlayer: true,
  isPlaying: false,
  currentSessionId: 'current',
  eventSessionId: 'other',
  serverProgress: { lastUpdate: 2000 },
  localProgress: { lastUpdate: 1000 }
}

test('a newer update from another session moves the paused player', () => {
  assert.equal(shouldUpdatePausedPlayerTime(base), true)
})

test('an update that is older than the local progress does not (#2133)', () => {
  assert.equal(shouldUpdatePausedPlayerTime({ ...base, serverProgress: { lastUpdate: 500 } }), false)
})

test('an update with the same time as the local progress does not', () => {
  assert.equal(shouldUpdatePausedPlayerTime({ ...base, serverProgress: { lastUpdate: 1000 } }), false)
})

test('the echo of the session the player is using never does', () => {
  assert.equal(shouldUpdatePausedPlayerTime({ ...base, eventSessionId: 'current' }), false)
})

test('a playing player is never moved', () => {
  assert.equal(shouldUpdatePausedPlayerTime({ ...base, isPlaying: true }), false)
})

test('a book that is not open in the player is not touched', () => {
  assert.equal(shouldUpdatePausedPlayerTime({ ...base, isMediaOpenInPlayer: false }), false)
})

test('a streamed book has no local progress: updates from other sessions apply as before', () => {
  assert.equal(shouldUpdatePausedPlayerTime({ ...base, localProgress: null }), true)
})
