# QuoteBook

QuoteBook is a personal writing notebook for bringing quotes and notes from different texts into the same draft. Open your writing desk, start a document, and keep a searchable quote library alongside your own words.

Save passages from uploaded PDFs or paste a quote from anywhere with its source information. Add your own annotations and keywords, then insert a passage into your writing with its citation attached. You can follow PDF citations back to the original page and return to the same draft.

## Features

- **Cross-text Writing Studio**: Draft rich-text notes with headings, bold, italic, links, lists, blockquotes, undo/redo, and autosave with local recovery and `409` conflict protection.
- **Sourced Quote Blocks & Inline Multi-Source Citations**: Insert immutable quote snapshots (`sourcedQuote`) with explicit **Update from source**, or type `@` / click **@ Cite** to drop compact, color-coded inline multi-source pills like `[Ishiguro, p. 2; Arendt, p. 118]`.
- **Live Source Peek**: Click any citation pill or quote block to inspect the exact highlighted PDF page inside the editor's right rail without losing your writing cursor or scroll position.
- **The Synthesis Table (`synthesis.html`)**: Compare themes across books and manual sources in a **Themes × Sources Matrix** (with multi-tag AND/OR filtering, dashed gap indicators, and mobile grouped list view), send entire theme rows into drafts, and build reusable **Synthesis Cards** linking 2–5 passages with explicit relationship labels (*Supports*, *Contrasts*, *Nuances*, *Same theme*) and your bridge analysis.
- **Bidirectional Backlinks & Multi-Style Bibliographies**: See `Cited in` backlinks on quotes and shelf books; export drafts with deduplicated References in Markdown, APA 7, MLA 9, Chicago, or BibTeX.
- **Deep PDF Reading Room**: Persistent zoom-invariant highlight anchors, in-book full-text search, side-by-side **Compare** split view, local offline Tesseract OCR (`eng`), and per-book quote PDF export.
- **Global Quick Jump (`Cmd/Ctrl+K`)**: Instant keyboard search across documents, quotes, synthesis cards, books, and cached PDF page text.
- **100% Local-First & Offline-Complete**: PDF.js, jsPDF, Tesseract.js (+ English traineddata), Tiptap 3, and Literata/DM Sans WOFF2 fonts are all bundled locally—zero runtime CDN dependencies.
- **Backup v3 & Safe Restore**: Export JSON (v3) or full ZIP backups (including PDFs) and restore with dry-run previews, conflict-preserving copies, and PDF re-attachment for metadata-only restores.
- **Local Security & Desktop Origin Stability**: Same-origin API middleware blocks cross-site/cross-origin mutations; Electron persists a dedicated local port (`47821`), enforces a single-instance lock, and serves Django via Waitress (`DEBUG=False`).

Existing assignment projects become documents once, preserving their collected quote order. The original project data remains in browser storage. Reading goals and review-status controls are no longer shown; historical reading data and bookmarks remain intact.

## Download QuoteBook

Download the installer for your laptop:

- [Download for Mac Apple Silicon](https://github.com/EricZzzz-sleep/QuoteBook/releases/latest/download/QuoteBook-mac.dmg) for M1, M2, M3, M4, or newer Macs.
- [Download for Windows](https://github.com/EricZzzz-sleep/QuoteBook/releases/latest/download/QuoteBook-windows.exe)

These links download the latest installer from GitHub Releases. The current Mac download is for Apple Silicon. The release workflow also builds `QuoteBook-mac-arm64.dmg` and `QuoteBook-mac-x64.dmg`; use the x64 file from the latest release for older Intel MacBooks once that workflow has published.

On macOS, signed and notarized builds should open normally. If QuoteBook is blocked because Apple cannot verify it is free of malware, the downloaded build is an unsigned fallback. Open `System Settings`, go to `Privacy & Security`, scroll to the security message for QuoteBook, and click `Open Anyway`. You can also try opening the Applications folder, Control-clicking `QuoteBook`, choosing `Open`, then choosing `Open` again. This warning is expected for fallback builds until the Mac app is signed and notarized with an Apple Developer account.

If a download link returns `404`, wait for the `Build desktop installers` GitHub Actions workflow to finish after the latest push to `main`. That workflow creates the GitHub Release and uploads the installer files.

If the workflow fails, open GitHub Releases, create a release with the tag `latest`, and upload the local files `dist/QuoteBook-mac.dmg`, `dist/QuoteBook-mac-arm64.dmg`, and `dist/QuoteBook-mac-x64.dmg` as temporary Mac downloads while the workflow is fixed.

To remove the macOS security warning for everyone, add these GitHub Actions secrets and rerun the `Build desktop installers` workflow:

- `MAC_CERTIFICATE`: Developer ID Application certificate exported as a `.p12` and base64 encoded.
- `MAC_CERTIFICATE_PASSWORD`: Password for the exported certificate.
- `APPLE_ID`: Apple Developer account email.
- `APPLE_APP_SPECIFIC_PASSWORD`: App-specific password for that Apple ID.
- `APPLE_TEAM_ID`: Apple Developer Team ID.

After installing, open QuoteBook from your Applications folder, Dock, Start menu, or Launchpad. Your PDFs and notes are saved locally on your laptop in QuoteBook's app-data folder.

## Web Version

QuoteBook can also be hosted as an installable web app. After someone opens it from a hosted URL, they can install it from the browser and launch it from their laptop like a normal app.

To publish the web version without a backend, host the static frontend files with GitHub Pages, Netlify, Vercel, or any static web host:

```text
frontend/
```

Static hosting uses the browser's local storage fallback, so each person's books, PDFs, and notes stay on their own laptop.

## Run Locally For Development

Use this if you want to run QuoteBook from the project files.

You need Python 3.10 or newer. From the project root, run one command:

```bash
python3 run.py
```

On Windows, run:

```bash
python run.py
```

Then open:

```text
http://localhost:8000
```

The first launch may take a minute because QuoteBook creates a local `.venv`, installs Django, and prepares the SQLite database.

If port `8000` is busy, choose another port:

```bash
PORT=8002 python3 run.py
```

If you already use Make, this also works:

```bash
make run
```

If you prefer to run Django manually:

```bash
.venv/bin/python -m pip install -r backend/requirements.txt
cd backend
../.venv/bin/python manage.py migrate
../.venv/bin/python manage.py runserver 8000
```

## Main Pages

- Writing desk: `http://localhost:8000/`
- Document editor: opened from the writing desk (`editor.html?id=…`)
- Synthesis table: `http://localhost:8000/synthesis.html`
- Quote library: `http://localhost:8000/notes.html`
- Shelf: `http://localhost:8000/shelf.html`
- Old Study links redirect to the writing desk.
- Book quotes: opened from the PDF reader
- PDF reader: opened from Shelf or a quote link

## Storage Notes

In the desktop app, uploaded PDFs and book metadata are saved in QuoteBook's app-data folder.

When running Django locally, uploaded PDFs are saved to `backend/uploads/pdfs/`, and book metadata is stored in `backend/db.sqlite3`.

If the backend is unavailable, the frontend falls back to browser IndexedDB storage. Browser storage is separated by origin, so `http://localhost:8000/` and `http://localhost:8002/` have different local libraries.

Uploaded PDFs are ignored by git except for `.gitkeep`, so local reading files do not become project changes.

## Editor Development

The editor uses Tiptap 3 with a locally bundled custom quote block. The generated `frontend/assets/editor.bundle.js` is checked in so serving `frontend/` works without a runtime CDN dependency for the editor.

After changing `frontend/editor-source.js` or its imported helpers:

```bash
npm ci
npm run build:editor
npm run check:frontend
```

Commit the rebuilt bundle with its source changes. Desktop builds rebuild the editor automatically before packaging the backend. The PDF reader retains its existing PDF.js and OCR dependencies.

## Document Storage and Recovery

Desktop and Django installations save documents and manual quotes in SQLite. Browser-only installations use new stores in the existing IndexedDB notebook; uploaded PDFs and saved captures keep their existing storage and IDs.

The editor writes a recovery copy on each change before sending serialized backend saves after a short pause. If the server is unavailable, the document stays bound to the same backend ID and its recovery copy survives a reload. Use **Retry** when the server returns. A revision conflict preserves your local draft and offers **Save a copy**, rather than replacing the other version. If browser storage itself fails, keep the page open and export the draft.

Browser-only documents remain on their original browser origin. There is no cloud sync or cross-device collaboration. Keep the same hostname and port to return to the same browser notebook.

## Testing & Verification Harness

```bash
# Fast static + backend checks (L1 + L2)
make harness-fast

# Full 4-layer verification harness (L1-L4: hygiene, backend security/concurrency/API,
# dual-network Playwright E2E + axe-core WCAG 2.1 AA, Electron policy & Waitress smoke)
make harness
```

Search quality is scored separately; see [`eval/README.md`](eval/README.md).

Individual commands:

```bash
.venv/bin/python backend/manage.py test books
npm run build:vendor
npm run build:editor
npm run check:frontend
npm run check:desktop
npx playwright install chromium
npm run test:browser
```

The browser suite launches Django with a disposable data directory, leaving your personal library untouched. It covers cross-text writing, rich formatting, source navigation, manual/PDF quote edits, snapshot preservation, autosave failure and conflict recovery, legacy project conversion, export, mobile layouts, and accessibility. To use an installed Chrome instead of Playwright Chromium, set `PLAYWRIGHT_CHANNEL=chrome`.

## My Contribution

- Designed the reading notebook experience and core user flow.
- Built the saved-page and PDF reader interactions.
- Implemented quote capture, tagging, quote management, and PDF export.
- Added cross-book keyword search and Markdown evidence briefs.
- Built Study analytics for reading time, daily pages, saved quotes, and finish-date goals.
- Built the Django API and local storage fallback behavior.
- Created project documentation and testing notes.

## Future Improvements

- Import web articles as sources.
- Compare full texts side by side.
- Restore complete notebook backups, including PDF files.
