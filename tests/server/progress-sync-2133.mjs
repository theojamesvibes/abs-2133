// Reproduces advplyr/audiobookshelf-app#2133 against a throwaway Audiobookshelf server
// container and checks both halves of the fix.
//
// A phone that was offline holds two saved local sessions of one downloaded book, an older one
// and the one last played, and syncs both (POST /api/session/local-all). The server applies them
// in the order sent and emits user_item_progress_updated for each one it accepts. The events the
// server really emits are then given to the app's decision function (utils/progressSync.js) for
// a paused player, with and without the local progress to compare against.
//
//   npm install && node tests/server/progress-sync-2133.mjs     (needs docker; exits 1 if a check fails)
//
// IMAGE picks the server image (default ghcr.io/advplyr/audiobookshelf:2.38.0).
import { execSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { shouldUpdatePausedPlayerTime } from '../../utils/progressSync.js'
const require = createRequire(import.meta.url)
const { io } = require('socket.io-client')
let failed = 0
const check = (ok, what) => { console.log(`   ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed++ }

const IMAGE = process.env.IMAGE || 'ghcr.io/advplyr/audiobookshelf:2.38.0'
const NAME = 'abs-repro-2133', PORT = 13399, BASE = `http://localhost:${PORT}/audiobookshelf`
const sh = (c) => execSync(c, { stdio: ['ignore', 'pipe', 'pipe'] }).toString()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

try { sh(`docker rm -f ${NAME}`) } catch {}
sh(`docker run -d --name ${NAME} -p ${PORT}:80 ${IMAGE}`)
try {
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`${BASE}/healthcheck`)).ok) break } catch {} await sleep(1000) }
  for (const b of ['Book A', 'Book B']) {
    sh(`docker exec ${NAME} sh -c 'mkdir -p "/audiobooks/${b}" && ffmpeg -loglevel error -f lavfi -i anullsrc=r=8000:cl=mono -t 20000 -c:a libmp3lame -b:a 8k "/audiobooks/${b}/${b}.mp3"'`)
  }
  const j = async (method, path, body, token) => {
    const r = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const t = await r.text(); try { return JSON.parse(t) } catch { return t }
  }
  await j('POST', '/init', { newRoot: { username: 'root', password: 'repro-pw' } })
  const login = await j('POST', '/login', { username: 'root', password: 'repro-pw' })
  const token = login.user.accessToken || login.user.token
  const lib = await j('POST', '/api/libraries', { name: 'Books', folders: [{ fullPath: '/audiobooks' }], mediaType: 'book' }, token)
  await j('POST', `/api/libraries/${lib.id}/scan`, null, token)
  let items = []
  for (let i = 0; i < 60 && items.length < 2; i++) { await sleep(1000); items = (await j('GET', `/api/libraries/${lib.id}/items`, null, token)).results || [] }
  if (items.length < 2) throw new Error('library scan did not find both books')
  const [bookA, bookB] = items.sort((a, b) => a.media.metadata.title.localeCompare(b.media.metadata.title))

  const events = []
  const socket = io(`http://localhost:${PORT}`, { path: '/audiobookshelf/socket.io', transports: ['websocket'] })
  await new Promise((res, rej) => { socket.on('connect', res); socket.on('connect_error', rej) })
  socket.emit('auth', token)
  socket.on('user_item_progress_updated', (p) => events.push(p))
  await sleep(1500)

  // One phone, one downloaded book, two saved sessions: an older one and the one last played.
  const now = Date.now()
  const session = (item, currentTime, updatedAt) => ({
    id: randomUUID(), libraryItemId: item.id, episodeId: null, mediaType: 'book', displayTitle: item.media.metadata.title, displayAuthor: null,
    duration: item.media.duration, playMethod: 3, startedAt: updatedAt - 600000, updatedAt, timeListening: 600, currentTime, mediaPlayer: 'AVPlayer'
  })
  const run = async (label, item, order) => {
    // The book already has progress on the server from an earlier, synced session.
    const first = session(item, 15000, Date.now())
    await j('POST', '/api/session/local-all', { sessions: [first], deviceInfo: { deviceId: 'repro-phone', clientName: 'Abs iOS' } }, token)
    await sleep(3000)
    // Then the phone is offline and plays twice; both sessions are saved on the phone.
    const older = session(item, 9464.684, Date.now() - 2000)   // the earlier of the two
    await sleep(10)
    const newest = session(item, 15853.199, Date.now())        // where the listener really is
    await sleep(1500)
    const sessions = order === 'oldest first' ? [older, newest] : [newest, older]
    const before = events.length
    await j('POST', '/api/session/local-all', { sessions, deviceInfo: { deviceId: 'repro-phone', clientName: 'Abs iOS' } }, token)
    await sleep(1500)
    const mine = events.slice(before)
    const final = await j('GET', `/api/me/progress/${item.id}`, null, token)
    console.log(`\n== ${label}: sessions sent ${order}`)
    console.log(`   server progress steps announced: ${mine.map((e) => e.data.currentTime).join(' -> ') || '(none)'}`)
    console.log(`   final server position: ${final.currentTime}`)
    // The phone: book open in the player, paused, playing session = newest; its local progress
    // was last written when that session was last updated.
    const local = { currentTime: newest.currentTime, lastUpdate: newest.updatedAt }
    let upstreamPos = local.currentTime, fixedPos = local.currentTime
    for (const e of mine) {
      const state = { isMediaOpenInPlayer: true, isPlaying: false, currentSessionId: newest.id, eventSessionId: e.sessionId, serverProgress: e.data }
      if (shouldUpdatePausedPlayerTime({ ...state, localProgress: null })) upstreamPos = e.data.currentTime // v0.14.2: no lastUpdate check
      if (shouldUpdatePausedPlayerTime({ ...state, localProgress: local })) fixedPos = e.data.currentTime
    }
    console.log(`   paused player, handler without the lastUpdate check (v0.14.2): ${upstreamPos}`)
    console.log(`   paused player, handler with the fix:                             ${fixedPos}`)
    check(final.currentTime === newest.currentTime, 'the server ends on the position of the newest session')
    check(fixedPos === newest.currentTime, 'the paused player stays where the listener is')
    if (order === 'oldest first') {
      check(mine.some((e) => e.data.currentTime === older.currentTime), 'reproduced: the server announced the old position on the way')
      check(upstreamPos === older.currentTime, 'reproduced: without the lastUpdate check the paused player is moved back to it')
    } else {
      check(!mine.some((e) => e.data.currentTime === older.currentTime), 'the old position is never announced')
    }
  }
  await run('Book A, sessions in an order v0.14.2 can send', bookA, 'oldest first')
  await run('Book B, sessions as sent with the fix', bookB, 'newest first')
  socket.close()
  console.log('\n== server log')
  console.log(sh(`docker logs ${NAME} 2>&1 | grep -E "Updating progress|Not updating progress|Creating new media progress" | sed -E 's/^.*\\[PlaybackSessionManager\\] //' | cut -c1-170`))
} finally {
  try { sh(`docker rm -f ${NAME}`) } catch {}
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nAll checks passed')
process.exit(failed ? 1 : 0)
