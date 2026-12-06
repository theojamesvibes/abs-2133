# Fix for advplyr/audiobookshelf-app#2133

A patch, tests and a reproduction for
[advplyr/audiobookshelf-app#2133](https://github.com/advplyr/audiobookshelf-app/issues/2133):
*iOS: stale local session overwrites newer progress on reconnect*.

> **Disclosure.** The analysis, the patch and the tests in this repository were written by an AI
> assistant (Claude). They were reviewed by me and the fix was tested by me on a physical iPhone
> against my own server; the server log from that test is in [`evidence/`](evidence/).

## What is here

| Path | What it is |
|---|---|
| [`patch/`](patch/) | The fix as one commit against `advplyr/audiobookshelf-app` `master` (`git am` / `git apply`) |
| branch [`fix/2133-stale-local-session`](../../tree/fix/2133-stale-local-session) | The same commit on top of upstream `master` ([diff](../../compare/upstream-master...fix/2133-stale-local-session)) |
| [`utils/progressSync.js`](utils/progressSync.js) | Copy of the one new JS file in the patch, so the tests here run the real code |
| [`tests/progressSync.test.mjs`](tests/progressSync.test.mjs) | Unit tests for that file (`npm test`, plain `node:test`, no dependencies) |
| [`tests/server/progress-sync-2133.mjs`](tests/server/progress-sync-2133.mjs) | Reproduction against a real server container (`npm run test:server`, needs Docker) |
| [`evidence/`](evidence/) | Output of the reproduction, and the server log of the device test |

The Swift unit test (`ApiClientTests.swift`) is part of the patch, in the app's existing
`AudiobookshelfUnitTests` target.

## Cause

1. While offline, a downloaded book can leave several saved `PlaybackSession` rows on the phone.
   A new one is created each time the player is opened; older ones are only removed after a
   successful sync.
2. On reconnect, `ApiClient.syncLocalSessionsWithServer` posts all of them to
   `/api/session/local-all` in the order Realm returns them.
3. The server (`PlaybackSessionManager.syncLocalSessionsRequest`) handles them sequentially. For
   each session whose `updatedAt` is not older than the stored progress it updates the progress
   and emits `user_item_progress_updated` with that session's id. If an older session comes
   before the latest one, the progress steps through the older position and an event is emitted
   for it.
4. In the app, `userMediaProgressUpdated` (`layouts/default.vue`) moves a paused player to the
   position of any such event that comes from a session other than the one open in the player.
   That is meant for progress from another device, but it also matches this phone's own older
   session from step 3, and the age of the update is not checked. The seek writes
   `session.currentTime`; the next play or jump syncs that position with a new `updatedAt`, and
   the server accepts it.

In the log in the issue this is the pair `9464.684` → `9474.684`: a position with few decimals
(it came through the web layer), then a +10 s jump from it.

On iOS there is a second problem on the same path. `userMediaProgressUpdated` calls
`this.$db.getLocalMediaProgressForServerItem(...)`, which is implemented in the Android plugin
but not in `ios/App/App/plugins/AbsDatabase.swift`. The call is rejected and the rest of the
handler does not run, so the local media progress of a downloaded item is never updated from a
socket event.

A related server behaviour seen while testing: when an item has no media progress yet, the first
session in the batch creates it with the server's current time, so a newer session later in the
same batch is rejected as older. Sending the latest session first avoids this as well.

## The fix

One commit, three changes and a test:

- **`ApiClient.swift`**: saved local sessions are synced most recently updated first
  (`sortSessionsForLocalSync`). The latest position is applied once; the server's existing
  `updatedAt` check then skips the older ones for progress, and they are still stored as sessions.
- **`layouts/default.vue`, `utils/progressSync.js`**: the paused player is only moved when the
  server progress is newer than the local media progress (`shouldUpdatePausedPlayerTime`). The
  server sets the progress `lastUpdate` to the session's `updatedAt`, so the two are comparable.
  Items without local media progress (streaming) behave as before.
- **`AbsDatabase.swift`**: `getLocalMediaProgressForServerItem` implemented for iOS, same
  behaviour as Android (resolves with nothing when there is no local media progress).
- **`ApiClientTests.swift`**: unit test for the sort order.

Sorting `req.body.sessions` by `updatedAt` descending on the server would fix the ordering for
every client, including the Android report in #1940. That is not part of this patch.

## How it was tested

| What | How | Result |
|---|---|---|
| Server behaviour and the handler decision | `npm run test:server`: a throwaway `ghcr.io/advplyr/audiobookshelf:2.38.0` container is sent two saved sessions of one book in both orders; the events it emits are given to `shouldUpdatePausedPlayerTime` | Oldest first reproduces the bug (old position announced; without the `lastUpdate` check the player is moved back). Newest first, and the check, each prevent it. [Output](evidence/server-repro-output.txt) |
| Handler decision | `npm test` | 7 tests pass |
| Session sort order | `ApiClientTests` in `AudiobookshelfUnitTests`, iOS simulator | 2 tests pass |
| Device | iPhone, downloaded book, two offline sessions, reconnect with the player paused | Player kept the latest position; server applied the latest session and rejected the older one. [Log](evidence/device-server-log.txt) |

Limits of that testing, stated plainly:

- The device run confirms the sort order. The `lastUpdate` check was not exercised on the device,
  because with sorted sessions no stale event is emitted; it is covered by the two Node tests.
- The failing behaviour itself was not observed on a device (no run on an unpatched build); it is
  reproduced by the server test.
- The Swift test and the build were run on a fork based on v0.14.2-beta with this patch applied
  (deployment target raised to iOS 15 for Xcode 27). Upstream `master` could not be built
  unchanged on the machine used. The patch applies cleanly to upstream `master` at `4fd4e4f2`.
- Android was not built or tested. The JS change runs on Android too; there
  `getLocalMediaProgressForServerItem` already exists.

## Running the tests

```sh
npm install
npm test               # unit tests, no Docker
npm run test:server    # reproduction against a server container, needs Docker
```

## Licence

The patch and the `fix/2133-stale-local-session` / `upstream-master` branches are derived from
Audiobookshelf and are under its licence, GPL-3.0 ([`LICENSE-GPL-3.0`](LICENSE-GPL-3.0)). Everything
else in this repository (README, tests, reproduction script, evidence) is under the MIT licence
([`LICENSE`](LICENSE)). `utils/progressSync.js` is offered under both.
