# QuoteBook

**A local-first notebook for turning what you read into what you write.**

Collect passages from PDFs and other sources, compare what different authors say on the same theme, and write with citations that always lead back to the exact page.

[Download for Mac (Apple Silicon)](https://github.com/EricZzzz-sleep/QuoteBook/releases/latest/download/QuoteBook-mac.dmg) · [Download for Windows](https://github.com/EricZzzz-sleep/QuoteBook/releases/latest/download/QuoteBook-windows.exe) · [Run from source](#run-from-source)

![Writing a draft in QuoteBook: an inline citation, a sourced quote block, and the source sidebar](docs/images/editor.png)

<sub>Demo library: public-domain passages from Thoreau, William James and Emerson.</sub>

## What it does

- **Read and capture.** Open PDFs, highlight passages, run offline OCR on scanned pages, and add your own notes and keywords. Paste quotes from anywhere else.
- **Compare across texts.** The synthesis table lays out themes against sources and marks the gaps. Link passages in a synthesis card and say whether they support, contrast or nuance each other.
- **Write with sources attached.** Insert a quote as a block or as an inline citation like `[James, p. 3]`. Peek at the original page without leaving the draft, and export with a bibliography in APA, MLA, Chicago or BibTeX.
- **Find things fast.** Ranked search across quotes, notes and tags, in any word order and in Chinese, plus `Ctrl/Cmd+K` to jump to any document, quote, book or PDF page.
- **Keep everything on your machine.** No account and no cloud. Every library and font is bundled, so the app works fully offline. Backups are plain JSON or a ZIP with your PDFs.

| Synthesis table | Ranked search |
| --- | --- |
| ![Themes against sources, with gaps marked](docs/images/synthesis.png) | ![Quote library finding a passage from out-of-order words](docs/images/library.png) |

## Engineering highlights

- **Desktop app from a web stack.** Electron wraps a Django backend served by Waitress and bundled with PyInstaller. GitHub Actions builds and publishes macOS and Windows installers on every push to `main`.
- **Edits are never silently lost.** Documents save a local recovery copy first, then sync with revision checks. A conflicting save keeps both versions instead of overwriting one.
- **Search quality is measured, not guessed.** An evaluation harness in [`eval/`](eval/README.md) scores the app's real search against labelled queries (Recall@5, MRR, nDCG, false hits), with bootstrap confidence intervals. CI fails if a change makes search worse.
- **Tested in four layers.** `scripts/harness.py` runs static checks, 66 Django tests, 39 Playwright end-to-end tests (each run on a normal and a fully offline network, with axe-core accessibility checks), and Electron security-policy tests.

| Search ([eval set](eval/README.md), Recall@5) | Before ranked search | Now |
| --- | --- | --- |
| Exact phrase | 100% | 100% |
| Same words, any order or ending | 0% | 87.5% |
| Unanswerable queries that still return results | 0% | 0% |
| Same idea, different words | 0% | 0%, next on the roadmap |

The evaluation set is small and AI-drafted (see its limits in [`eval/README.md`](eval/README.md)); treat these numbers as a development guide.

## How it fits together

```mermaid
flowchart LR
  UI["Frontend<br/>vanilla JS, TipTap editor,<br/>PDF.js, Tesseract.js"] -->|same-origin JSON API| API["Django backend<br/>Waitress server"]
  API --> DB[("SQLite<br/>+ PDF files")]
  UI -.->|offline fallback| IDB[("IndexedDB")]
  E["Electron shell"] --> UI
  E -->|starts| API
```

The same frontend runs three ways: inside the desktop app, against `run.py` during development, or as a static site that stores everything in the browser.

## Run from source

You need Python 3.10 or newer.

```bash
python3 run.py          # on Windows: python run.py
```

Then open <http://localhost:8000>. The first launch creates a `.venv`, installs Django and prepares the database, so it can take a minute. Use `PORT=8002 python3 run.py` if port 8000 is busy.

## Testing

```bash
make harness-fast        # static checks and Django tests
make harness             # everything, including Playwright end-to-end and Electron checks
npm run eval             # search quality report
npm run eval:label       # label passage relationships for the evaluation set
```

The browser tests start Django with a throwaway data folder, so your own library is never touched. After changing `frontend/editor-source.js`, rebuild the editor bundle with `npm run build:editor` and commit it.

## Installing on macOS

If macOS says it cannot verify QuoteBook, the build is unsigned. Open **System Settings > Privacy & Security**, find the message about QuoteBook and click **Open Anyway**. Older Intel Macs should use `QuoteBook-mac-x64.dmg` from the [latest release](https://github.com/EricZzzz-sleep/QuoteBook/releases/latest).

<details>
<summary>Signing and releasing</summary>

Installers are built by the `Build desktop installers` workflow after each push to `main`. If a download link returns 404, that workflow has not finished yet.

To sign and notarize the Mac app, add these repository secrets and rerun the workflow: `MAC_CERTIFICATE` (Developer ID Application `.p12`, base64 encoded), `MAC_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID`.
</details>

## Where your data lives

- **Desktop app:** PDFs, quotes and documents are stored in QuoteBook's app-data folder.
- **Running from source:** `backend/db.sqlite3` and `backend/uploads/pdfs/`. Uploaded PDFs are ignored by git.
- **Browser only:** IndexedDB, separate for each address and port.

## License

[MIT](LICENSE)
