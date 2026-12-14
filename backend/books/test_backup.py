import io
import json
import tempfile
import uuid
import zipfile
from pathlib import Path

from django.conf import settings

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings

from .models import Book, Capture, ManualQuote, Source, WritingDocument


TEST_MEDIA_ROOT = tempfile.mkdtemp(prefix="quotebook-backup-media-")


@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class BackupRestoreTests(TestCase):
    def make_pdf(self, name="sample.pdf"):
        return SimpleUploadedFile(name, b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF", content_type="application/pdf")

    def test_v3_export_wipe_restore_round_trip_and_idempotency(self):
        upload = self.client.post(
            "/api/books/",
            {"title": "Never Let Me Go", "author": "Kazuo Ishiguro", "year": "2005", "totalPages": "288", "pdf": self.make_pdf()},
        )
        self.assertEqual(upload.status_code, 201)
        book_id = upload.json()["book"]["id"]

        cap = self.client.post(
            f"/api/books/{book_id}/captures/",
            {"type": "notes", "quote": "Memories, even your most precious ones, fade surprisingly quickly.", "page": 4, "tags": ["memory"]},
            content_type="application/json",
        )
        self.assertEqual(cap.status_code, 201)

        mq = self.client.post(
            "/api/manual-quotes/",
            {"quote": "Action is the political activity par excellence.", "sourceTitle": "The Human Condition", "author": "Hannah Arendt", "year": "1958", "page": 9},
            content_type="application/json",
        )
        self.assertEqual(mq.status_code, 201)

        doc = self.client.post(
            "/api/documents/",
            {"title": "Memory & Action", "content": {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Draft body"}]}]}},
            content_type="application/json",
        )
        self.assertEqual(doc.status_code, 201)
        doc_id = doc.json()["document"]["id"]

        # Export v3 JSON & full ZIP
        export_resp = self.client.get("/api/backup/")
        self.assertEqual(export_resp.status_code, 200)
        backup = export_resp.json()
        self.assertEqual(backup["version"], 3)
        self.assertEqual(len(backup["books"]), 1)
        self.assertEqual(len(backup["documents"]), 1)
        self.assertEqual(len(backup["manualQuotes"]), 1)
        self.assertEqual(len(backup["sources"]), 1)

        zip_resp = self.client.get("/api/backup/full.zip")
        self.assertEqual(zip_resp.status_code, 200)
        with zipfile.ZipFile(io.BytesIO(b"".join(zip_resp.streaming_content))) as zf:
            names = set(zf.namelist())
            self.assertIn("quotebook-backup.json", names)
            self.assertIn(f"pdfs/{book_id}.pdf", names)

        # Wipe database completely
        WritingDocument.objects.all().delete()
        ManualQuote.objects.all().delete()
        Source.objects.all().delete()
        Capture.objects.all().delete()
        Book.objects.all().delete()

        # Dry run preview first
        preview = self.client.post("/api/backup/restore/?dry_run=1", data=backup, content_type="application/json")
        self.assertEqual(preview.status_code, 200)
        self.assertEqual(preview.json()["summary"]["added"]["books"], 1)
        self.assertEqual(Book.objects.count(), 0)

        # Real restore
        restored = self.client.post("/api/backup/restore/", data=backup, content_type="application/json")
        self.assertEqual(restored.status_code, 200)
        self.assertEqual(Book.objects.count(), 1)
        self.assertEqual(Capture.objects.count(), 1)
        self.assertEqual(ManualQuote.objects.count(), 1)
        self.assertEqual(Source.objects.count(), 1)
        self.assertEqual(WritingDocument.objects.count(), 1)

        # Restored book has missing-PDF state until re-attached, captures remain visible
        restored_book = self.client.get(f"/api/books/{book_id}/").json()["book"]
        self.assertFalse(restored_book["hasPdf"])
        self.assertEqual(len(restored_book["notes"]), 1)
        self.assertEqual(restored_book["year"], "2005")

        # Re-attach PDF
        reattach = self.client.post(f"/api/books/{book_id}/pdf/", {"pdf": self.make_pdf("reattached.pdf"), "totalPages": "288"})
        self.assertEqual(reattach.status_code, 200)
        self.assertTrue(reattach.json()["book"]["hasPdf"])

        # Re-importing same backup is idempotent
        again = self.client.post("/api/backup/restore/", data=backup, content_type="application/json")
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.json()["summary"]["added"]["documents"], 0)
        self.assertEqual(again.json()["summary"]["unchanged"]["documents"], 1)
        self.assertEqual(WritingDocument.objects.count(), 1)

        # Conflicting document (same id, different content) preserves both copies
        conflicting = json.loads(json.dumps(backup))
        conflicting["documents"][0]["title"] = "Edited Elsewhere"
        conflict_resp = self.client.post("/api/backup/restore/", data=conflicting, content_type="application/json")
        self.assertEqual(conflict_resp.status_code, 200)
        self.assertEqual(conflict_resp.json()["summary"]["conflicts"]["documents"], 1)
        self.assertEqual(WritingDocument.objects.count(), 2)
        self.assertEqual(WritingDocument.objects.get(id=doc_id).title, "Memory & Action")

    def test_v1_backup_converts_legacy_projects_and_rejects_bad_payloads(self):
        book_id = str(uuid.uuid4())
        proj_id = str(uuid.uuid4())
        v1_backup = {
            "app": "QuoteBook",
            "version": 1,
            "books": [
                {
                    "id": book_id,
                    "title": "Legacy Book",
                    "totalPages": 20,
                    "currentPage": 5,
                    "notes": [{"id": "q1", "quote": "Legacy passage.", "page": 5, "tags": ["history"]}],
                }
            ],
            "projects": [
                {
                    "id": proj_id,
                    "name": "Seminar Essay",
                    "quoteRefs": [{"bookId": book_id, "quoteId": "q1"}],
                }
            ],
        }
        resp = self.client.post("/api/backup/restore/", data=v1_backup, content_type="application/json")
        self.assertEqual(resp.status_code, 200)
        doc = WritingDocument.objects.get(id=proj_id)
        self.assertEqual(doc.title, "Seminar Essay")
        self.assertIn("Legacy passage.", json.dumps(doc.content))

        # Invalid version & malformed payloads rejected
        self.assertEqual(self.client.post("/api/backup/restore/", data={"version": 99}, content_type="application/json").status_code, 400)
        self.assertEqual(self.client.post("/api/backup/restore/", data={"version": 3, "books": "nope"}, content_type="application/json").status_code, 400)


@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class BackupRestoreReviewRegressionTests(TestCase):
    """Regressions found in the afbe7dc review."""

    def restore(self, payload, dry_run=False):
        url = "/api/backup/restore/" + ("?dry_run=1" if dry_run else "")
        return self.client.post(url, json.dumps(payload), content_type="application/json")

    def make_book(self):
        pdf = SimpleUploadedFile("红楼梦.pdf", b"%PDF-1.4\n%%EOF", content_type="application/pdf")
        res = self.client.post("/api/books/", {"title": "Dream", "author": "Cao", "totalPages": "10", "pdf": pdf})
        self.assertEqual(res.status_code, 201)
        return res.json()["book"]

    def snapshot(self, quote):
        return {"key": quote, "quoteId": quote, "kind": "manual", "quote": quote, "sourceTitle": "S", "author": "A", "page": 1}

    def test_backups_larger_than_django_default_are_accepted(self):
        big_note = "x" * (3 * 1024 * 1024)
        payload = {"version": 3, "manualQuotes": [{"id": str(uuid.uuid4()), "quote": "Big", "note": big_note}]}
        self.assertEqual(self.restore(payload).status_code, 200)

    def test_unicode_pdf_filename_is_kept(self):
        self.assertEqual(self.make_book()["fileName"], "红楼梦.pdf")

    def test_unchanged_cluster_round_trip_is_not_a_conflict(self):
        created = self.client.post("/api/clusters/", {
            "title": "Card", "claimNote": "Bridge",
            "items": [{"quoteKey": "manual:a", "relation": "supports", "snapshot": self.snapshot("a")},
                      {"quoteKey": "manual:b", "relation": "contrasts", "snapshot": self.snapshot("b")}],
        }, content_type="application/json")
        self.assertEqual(created.status_code, 201)
        backup = self.client.get("/api/backup/").json()
        summary = self.restore(backup).json()["summary"]
        self.assertEqual(summary["conflicts"]["synthesisClusters"], 0)
        self.assertEqual(summary["unchanged"]["synthesisClusters"], 1)

    def test_conflicting_document_reimport_is_idempotent(self):
        doc = self.client.post("/api/documents/", {"title": "D", "content": {"type": "doc", "content": [{"type": "paragraph"}]}}, content_type="application/json").json()["document"]
        backup = self.client.get("/api/backup/").json()
        backup["documents"][0]["content"] = {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Edited elsewhere"}]}]}
        self.restore(backup)
        self.restore(backup)
        self.assertEqual(WritingDocument.objects.count(), 2)
        self.assertTrue(WritingDocument.objects.filter(id=doc["id"]).exists())

    def test_conflicting_manual_quote_and_capture_keep_both(self):
        mq = self.client.post("/api/manual-quotes/", {"quote": "Original"}, content_type="application/json").json()["quote"]
        book = self.make_book()
        self.client.post(f"/api/books/{book['id']}/captures/", {"type": "notes", "quote": "Captured", "page": 2}, content_type="application/json")
        backup = self.client.get("/api/backup/").json()
        backup["manualQuotes"][0]["quote"] = "Edited elsewhere"
        backup["books"][0]["notes"][0]["quote"] = "Captured, edited elsewhere"
        summary = self.restore(backup).json()["summary"]
        self.assertEqual(summary["conflicts"]["manualQuotes"], 1)
        self.assertEqual(summary["conflicts"]["captures"], 1)
        self.assertEqual(ManualQuote.objects.get(id=mq["id"]).quote, "Original")
        self.assertTrue(ManualQuote.objects.filter(quote="Edited elsewhere").exists())
        self.assertEqual(Capture.objects.filter(book_id=book["id"]).count(), 2)
        # Re-importing the same backup adds nothing further.
        self.restore(backup)
        self.assertEqual(ManualQuote.objects.count(), 2)
        self.assertEqual(Capture.objects.filter(book_id=book["id"]).count(), 2)

    def test_malformed_review_count_does_not_crash_and_inline_docs_get_schema_2(self):
        bid = str(uuid.uuid4())
        inline = {"type": "inlineCitation", "attrs": {"items": [self.snapshot("q")]}}
        payload = {
            "version": 3,
            "books": [{"id": bid, "title": "No PDF", "totalPages": 3, "notes": [{"id": "c1", "quote": "Q", "page": 1, "reviewCount": "abc"}]}],
            "documents": [{"id": str(uuid.uuid4()), "title": "Inline", "schemaVersion": 1, "content": {"type": "doc", "content": [{"type": "paragraph", "content": [inline]}]}}],
        }
        res = self.restore(payload)
        self.assertEqual(res.status_code, 200)
        self.assertEqual(Capture.objects.get(id="c1").review_count, 0)
        self.assertEqual(WritingDocument.objects.get(title="Inline").schema_version, 2)


@override_settings(MEDIA_ROOT=tempfile.mkdtemp(prefix="quotebook-zip-restore-"))
class FullZipRestoreTests(TestCase):
    PDF_BYTES = b"%PDF-1.4\n% zip restore fixture\n1 0 obj<<>>endobj\n%%EOF"

    def upload_book(self):
        pdf = SimpleUploadedFile("Never Let Me Go.pdf", self.PDF_BYTES, content_type="application/pdf")
        response = self.client.post("/api/books/", {"title": "Never Let Me Go", "author": "Kazuo Ishiguro", "totalPages": "3", "pdf": pdf})
        self.assertEqual(response.status_code, 201)
        return response.json()["book"]["id"]

    def export_zip(self):
        response = self.client.get("/api/backup/full.zip")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response["Content-Type"], "application/zip")
        return b"".join(response.streaming_content)

    def post_zip(self, data, dry_run=False, name="quotebook-full-backup.zip"):
        upload = SimpleUploadedFile(name, data, content_type="application/zip")
        url = "/api/backup/restore-zip/" + ("?dry_run=1" if dry_run else "")
        return self.client.post(url, {"archive": upload})

    def test_zip_round_trip_restores_pdf_bytes(self):
        book_id = self.upload_book()
        archive = self.export_zip()
        for book in Book.objects.all():
            book.delete()

        preview = self.post_zip(archive, dry_run=True)
        self.assertEqual(preview.status_code, 200, preview.content)
        self.assertEqual(preview.json()["summary"]["pdfs"]["attached"], 1)
        self.assertFalse(Book.objects.exists())

        restored = self.post_zip(archive)
        self.assertEqual(restored.status_code, 200, restored.content)
        self.assertEqual(restored.json()["summary"]["pdfs"]["attached"], 1)
        book = Book.objects.get(id=book_id)
        with book.pdf.open("rb") as handle:
            self.assertEqual(handle.read(), self.PDF_BYTES)
        # The reader can open it again through the normal API.
        self.assertTrue(self.client.get(f"/api/books/{book_id}/").json()["book"].get("pdfUrl"))

        again = self.post_zip(archive)
        self.assertEqual(again.json()["summary"]["pdfs"], {"attached": 0, "alreadyPresent": 1, "invalid": 0})

    def test_existing_pdf_is_never_replaced(self):
        book_id = self.upload_book()
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("quotebook-backup.json", json.dumps({"version": 3, "books": [{"id": book_id, "title": "Never Let Me Go", "notes": []}]}))
            zf.writestr(f"pdfs/{book_id}.pdf", b"%PDF-1.7 replacement")
        response = self.post_zip(archive.getvalue())
        self.assertEqual(response.status_code, 200, response.content)
        with Book.objects.get(id=book_id).pdf.open("rb") as handle:
            self.assertEqual(handle.read(), self.PDF_BYTES)

    def test_zip_slip_and_junk_entries_are_ignored(self):
        book_id = str(uuid.uuid4())
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("quotebook-backup.json", json.dumps({"version": 3, "books": [{"id": book_id, "title": "Restored", "notes": []}]}))
            zf.writestr("../../escape.pdf", b"%PDF-1.4 escape")
            zf.writestr(f"pdfs/../../{book_id}.pdf", b"%PDF-1.4 escape")
            zf.writestr(f"pdfs/{book_id}.pdf", b"not a pdf")
        response = self.post_zip(archive.getvalue())
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(response.json()["summary"]["pdfs"], {"attached": 0, "alreadyPresent": 0, "invalid": 1})
        book = Book.objects.get(id=book_id)
        self.assertFalse(book.pdf)
        media = Path(settings.MEDIA_ROOT)
        self.assertFalse(any(p.name.startswith("escape") for p in media.rglob("*.pdf")))

    def test_rejects_non_zip_and_zip_without_backup_json(self):
        self.assertEqual(self.post_zip(b"%PDF-1.4 not a zip").status_code, 400)
        archive = io.BytesIO()
        with zipfile.ZipFile(archive, "w") as zf:
            zf.writestr("notes.txt", "hello")
        response = self.post_zip(archive.getvalue())
        self.assertEqual(response.status_code, 400)
        self.assertIn("quotebook-backup.json", response.json()["error"])

    def test_cross_site_zip_restore_is_blocked(self):
        upload = SimpleUploadedFile("b.zip", b"PK", content_type="application/zip")
        response = self.client.post("/api/backup/restore-zip/", {"archive": upload}, HTTP_ORIGIN="https://evil.example")
        self.assertEqual(response.status_code, 403)
