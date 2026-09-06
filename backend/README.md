# QuoteBook Backend

This Django backend serves the static frontend, saves uploaded PDFs to disk, stores book metadata in SQLite, and exposes the local API used by the reader, writing desk, document editor, and quote library.

## Run Locally

From the project root:

```bash
python3 run.py
```

On Windows, use `python run.py`. The launcher creates `.venv`, installs dependencies, runs migrations, and starts the app at `http://localhost:8000`.

Uploaded PDFs are saved in:

```text
backend/uploads/pdfs/
```

The frontend expects the backend API on the same origin as the served pages. With the commands above, open `http://localhost:8000`.

For downloadable laptop apps, use the Electron/PyInstaller packaging flow from the project root. Desktop builds store each user's library in their OS app-data folder. The static PWA remains available for browser-based hosting.


## Writing API

| Resource | Collection | Detail |
| --- | --- | --- |
| Documents | `GET, POST /api/documents/` | `GET, PATCH, DELETE /api/documents/{id}/` |
| Manual quotes | `GET, POST /api/manual-quotes/` | `GET, PATCH, DELETE /api/manual-quotes/{id}/` |

Documents contain `id`, `title`, `content` (Tiptap JSON), `schemaVersion: 1`, `revision`, `createdAt`, and `updatedAt`. PATCH requires the last acknowledged integer `revision`; a stale revision returns HTTP 409 without changing the saved document. POST accepts a client-generated UUID and returns an existing document unchanged on a repeated creation request.

Manual quotes contain `id`, `quote`, `note`, `tags`, `sourceTitle`, `author`, optional `page`, and timestamps. Quote text is required; source metadata is optional. The manual-quote collection returns a `quotes` array; document collections return a `documents` array.

The existing PDF capture PATCH route also accepts `quote`, `note`, `tags`, and `page` independently of `status`. Content edits preserve the capture ID, creation date, and existing review metadata.

Migration `0005_writing_documents` adds two tables without altering saved PDF captures or historical activity. Project conversion runs in the frontend because legacy project collections live in each browser's local storage.
