# Ma Bibliothèque

Personal reading PWA (Netflix-like look) for the owner only: PDF, CBZ and image folders, read on Mac, PC and iPhone.
Live: https://ewzix1234.github.io/biblioth-que/ (repo `ewzix1234/biblioth-que`, GitHub Pages on `main`, root).

The owner is not a developer: answer in French, short, no jargon.

## Decisions (keep them)

- No scraping of sites (bdplus.cc, Scribd... refused: copyrighted content, paywalls). The owner adds their own files only. If a link is blocked, say so plainly.
- Library = "En cours" row, then one row per series with the tomes not started (a tome being read is only in "En cours"; sorted by tome number, "x / y lus" count), "Autres lectures", then "Terminés" last (finished books leave their series; newest first). No "all books" grid.
- Series and number: read from ComicInfo.xml (CBZ), else guessed from the title, editable (tap the reader title, right-click a tome on Mac/PC, or the pencil in Réglages). The edit sheet lists existing series as chips, plus "Aucune" to move a tome to "Autres lectures". They sync.
- A tome already in the library is refused (content fingerprint).
- Deleting a finished tome frees its file but keeps its cover in "Terminés" (`removed: true`, dimmed). Adding the same file again puts it back with its progress. A second deletion removes the cover too. Unfinished tomes are deleted entirely. Réglages shows the space used and can free all finished tomes at once.
- Every deletion and disabling of sync asks first, using the in-app `ask()` sheet (never `confirm`/`prompt`).
- Progress is saved at every page; a stale IndexedDB connection is reopened and the save retried once (db.js `withRetry`). "En cours" = not finished and page > 1, so going back to page 1 removes a book from it. Re-opening a finished book restarts at page 1 only if it was left at the end; turning to a page past 1 that is not the last un-marks it, so it is back in "En cours". Reader buttons come back when the mouse moves.
- Broken or incomplete imports show a clear error. They are never added silently.
- Sync: private GitHub Gist (`bibliotheque-sync.json`); the owner pastes their own token. Never type a real token yourself. Opening a book saves nothing; only turning a page does. `syncedAt` tells which side changed since the last sync; if both did, the furthest page wins (see `compare` in sync.js). If newer progress arrives while the book is open, the reader goes to it. An unreadable Gist file stops the sync instead of being overwritten.
- Dark mode by default, light mode available. Manga direction (right to left) is set per book.
- Two page modes (button in the reader, remembered on the device): "one page" (default everywhere), which shows two pages only for a real double-page drawing, and "always two pages", paired as in the printed book (the detected drawings give the odd/even side; without any, the cover is alone).
- The Manga/Livre button only changes which way the arrows go. Side by side, pages follow the direction found in the drawings, so the halves are never swapped.
- Last page of a tome: a button opens the next one (first unfinished tome with a higher number in the same series). Nothing opens by itself.
- Zoom in the reader: two fingers (phone, or trackpad in Chrome), up to 5x, redrawn sharper once the fingers stop; one finger moves the page. While zoomed, a tap only shows/hides the buttons. Turning the page goes back to the normal size.
- Covers are shown as data URLs and pages are re-read after `db.reconnect()`: Safari loses images read from IndexedDB when the app stays open for long (blue "?").
- The screen stays on while reading (10 minutes per page at most). No swipe to turn pages: the owner does not want it.
- The owner's other apps share this address (ewzix1234.github.io): only delete caches named `bibliotheque-*`.
- The app starts from its offline copy at once, whatever the network. Updates download in the background and show immediately if nothing was touched yet, else at the next start.
- Detection (`spreads.js`) was calibrated on Blue Lock tomes 21, 24 and 28. Raise `SPREADS_VERSION` when changing it: books are then re-analysed once when opened.

## Structure

- `index.html`: page and sheets (`#addDialog`, `#syncDialog`, `#editDialog`, `#askDialog`)
- `app.js`: library, import (PDF / CBZ / images), reader, sheets
- `db.js`: IndexedDB (`books` = info, `files` = PDF Blob or list of image Blobs)
- `sync.js`: Gist sync (the newest `updatedAt` wins per book)
- `spreads.js`: detects drawings split across 2 images
- `sw.js`: offline cache. **Bump `VERSION` on every update**, otherwise no device ever gets the change (files are served from the cache first). In local tests too: bump it, or unregister the worker and clear the caches.
- `vendor/`: pdf.js 6.5 (legacy build), fflate 0.8.3 (CBZ)
- `test-fixtures/` (not in git): sample CBZ, PDF and image files for tests

## Testing

- `~/.claude/launch.json` has `bibliotheque` (port 8781: holds the owner's real book, never modify it) and `bibliotheque-test` (port 8782: separate empty database for tests).
- Test like a user: import, read, resume, finish, edit, delete, sync errors, dark/light, 375px mobile, offline.

## Deploy

`git push` (osxkeychain) to `main`; GitHub Pages updates in about 1 minute. Tag `stable-*` marks validated versions.
