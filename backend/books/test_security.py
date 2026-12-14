import base64
import os
import tempfile
from pathlib import Path

from django.core.files.uploadedfile import SimpleUploadedFile
from django.test import TestCase, override_settings

from .models import Book, ManualQuote, WritingDocument


TEST_MEDIA_ROOT = tempfile.mkdtemp(prefix="quotebook-security-media-")


@override_settings(MEDIA_ROOT=TEST_MEDIA_ROOT)
class SecurityApiTests(TestCase):
    def make_pdf(self, name="valid.pdf", content=b"%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF"):
        return SimpleUploadedFile(name, content, content_type="application/pdf")

    def create_book(self):
        return Book.objects.create(
            title="Test Book",
            file_name="test.pdf",
            pdf=self.make_pdf("test.pdf"),
            total_pages=10,
            current_page=1,
        )

    def test_cross_site_text_plain_post_rejected(self):
        book = self.create_book()
        targets = [
            ("/api/manual-quotes/", '{"quote":"evil"}'),
            ("/api/documents/", '{"title":"evil"}'),
            (f"/api/books/{book.id}/captures/", '{"type":"notes","quote":"evil"}'),
        ]
        for url, payload in targets:
            resp = self.client.post(
                url,
                data=payload,
                content_type="text/plain",
                HTTP_ORIGIN="https://evil.example",
            )
            self.assertEqual(resp.status_code, 403, f"Expected 403 for {url}, got {resp.status_code}")
        self.assertEqual(ManualQuote.objects.count(), 0)
        self.assertEqual(WritingDocument.objects.count(), 0)
        book.refresh_from_db()
        self.assertEqual(book.notes, [])

    def test_cross_site_multipart_book_upload_rejected(self):
        resp = self.client.post(
            "/api/books/",
            {"title": "Evil Upload", "pdf": self.make_pdf()},
            HTTP_ORIGIN="https://evil.example",
        )
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(Book.objects.count(), 0)

    def test_cross_port_localhost_origin_rejected(self):
        resp = self.client.post(
            "/api/manual-quotes/",
            data='{"quote":"cross-port"}',
            content_type="application/json",
            HTTP_HOST="127.0.0.1:8771",
            HTTP_ORIGIN="http://127.0.0.1:8772",
        )
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(ManualQuote.objects.count(), 0)

    def test_sec_fetch_site_cross_site_patch_delete_rejected(self):
        quote = ManualQuote.objects.create(quote="Keep me")
        url = f"/api/manual-quotes/{quote.id}/"
        patch_resp = self.client.patch(
            url,
            data='{"quote":"hacked"}',
            content_type="application/json",
            HTTP_SEC_FETCH_SITE="cross-site",
        )
        self.assertEqual(patch_resp.status_code, 403)
        del_resp = self.client.delete(url, HTTP_SEC_FETCH_SITE="cross-site")
        self.assertEqual(del_resp.status_code, 403)
        quote.refresh_from_db()
        self.assertEqual(quote.quote, "Keep me")

    def test_no_origin_and_same_origin_allowed(self):
        # No Origin header (curl / Playwright request / local tooling)
        r1 = self.client.post("/api/manual-quotes/", data={"quote": "Local tool"}, content_type="application/json")
        self.assertEqual(r1.status_code, 201)

        # Same-origin localhost
        r2 = self.client.post(
            "/api/manual-quotes/",
            data={"quote": "Same origin"},
            content_type="application/json",
            HTTP_HOST="127.0.0.1:8000",
            HTTP_ORIGIN="http://127.0.0.1:8000",
            HTTP_SEC_FETCH_SITE="same-origin",
        )
        self.assertEqual(r2.status_code, 201)

    def test_no_wildcard_cors_header_on_any_endpoint(self):
        for url in ("/", "/api/books/", "/api/documents/", "/api/manual-quotes/", "/api/stats/"):
            resp = self.client.get(url)
            self.assertNotEqual(resp.get("Access-Control-Allow-Origin"), "*", f"Wildcard CORS on {url}")

    def test_disallowed_host_header_rejected(self):
        with override_settings(ALLOWED_HOSTS=["localhost", "127.0.0.1"]):
            resp = self.client.get("/api/books/", HTTP_HOST="evil.example")
            self.assertEqual(resp.status_code, 400)

    def test_json_endpoint_requires_application_json_content_type(self):
        resp = self.client.post(
            "/api/manual-quotes/",
            data='{"quote":"text plain"}',
            content_type="text/plain",
        )
        self.assertEqual(resp.status_code, 415)
        self.assertEqual(ManualQuote.objects.count(), 0)

    def test_pdf_upload_magic_bytes_size_limit_and_filename_sanitization(self):
        # Missing %PDF- magic bytes
        fake_pdf = SimpleUploadedFile("fake.pdf", b"<html>not a pdf</html>", content_type="application/pdf")
        r_magic = self.client.post("/api/books/", {"title": "Fake", "pdf": fake_pdf})
        self.assertEqual(r_magic.status_code, 400)

        # Exceeds configured upload size limit (override to 100 bytes for test)
        with override_settings(QUOTEBOOK_MAX_UPLOAD_BYTES=64):
            big_pdf = self.make_pdf("big.pdf", b"%PDF-1.4\n" + b"A" * 200)
            r_big = self.client.post("/api/books/", {"title": "Too Big", "pdf": big_pdf})
            self.assertEqual(r_big.status_code, 413)

        # Path traversal characters sanitized
        tricky = self.make_pdf("../../evil/..\\book.pdf")
        r_ok = self.client.post("/api/books/", {"title": "Clean", "pdf": tricky})
        self.assertEqual(r_ok.status_code, 201)
        book = Book.objects.get(id=r_ok.json()["book"]["id"])
        self.assertNotIn("..", book.file_name)
        self.assertNotIn("/", book.file_name)
        self.assertNotIn("\\", book.file_name)
        self.assertTrue(Path(book.pdf.path).resolve().is_relative_to(Path(TEST_MEDIA_ROOT).resolve()))

    def test_cover_image_validation(self):
        valid_b64 = base64.b64encode(b"\xff\xd8\xff\xe0test").decode("ascii")
        r_ok = self.client.post(
            "/api/books/",
            {"title": "With Cover", "coverImage": f"data:image/jpeg;base64,{valid_b64}", "pdf": self.make_pdf()},
        )
        self.assertEqual(r_ok.status_code, 201)

        bad_covers = [
            "https://evil.example/tracker.png",
            "javascript:alert(1)",
            "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
            "data:image/jpeg;base64," + ("A" * (600 * 1024)),
        ]
        for bad in bad_covers:
            r_bad = self.client.post(
                "/api/books/",
                {"title": "Bad Cover", "coverImage": bad, "pdf": self.make_pdf()},
            )
            self.assertEqual(r_bad.status_code, 400, f"Expected 400 for coverImage: {bad[:40]}")

    def test_delete_book_cleans_disk_file_on_commit(self):
        resp = self.client.post("/api/books/", {"title": "Disposable", "pdf": self.make_pdf("disposable.pdf")})
        self.assertEqual(resp.status_code, 201)
        book = Book.objects.get(id=resp.json()["book"]["id"])
        disk_path = Path(book.pdf.path)
        self.assertTrue(disk_path.exists())

        with self.captureOnCommitCallbacks(execute=True):
            del_resp = self.client.delete(f"/api/books/{book.id}/")
        self.assertEqual(del_resp.status_code, 200)
        self.assertFalse(disk_path.exists())

    def test_debug_false_404_and_persistent_secret_key(self):
        with override_settings(DEBUG=False):
            resp = self.client.get("/definitely-not-a-route")
            self.assertEqual(resp.status_code, 404)
            self.assertNotIn("URLconf", resp.content.decode("utf-8", errors="ignore"))

        from reading_tracker.settings import load_or_create_secret_key

        with tempfile.TemporaryDirectory(prefix="quotebook-secret-") as tmp:
            data_dir = Path(tmp)
            env_backup = os.environ.pop("QUOTEBOOK_SECRET_KEY", None)
            try:
                key1 = load_or_create_secret_key(data_dir)
                key2 = load_or_create_secret_key(data_dir)
                self.assertEqual(key1, key2)
                self.assertGreaterEqual(len(key1), 32)
                self.assertTrue((data_dir / "secret_key").exists())
            finally:
                if env_backup is not None:
                    os.environ["QUOTEBOOK_SECRET_KEY"] = env_backup
