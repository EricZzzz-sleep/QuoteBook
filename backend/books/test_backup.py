import io
import json
import tempfile
import uuid
import zipfile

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
        with zipfile.ZipFile(io.BytesIO(zip_resp.content)) as zf:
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
