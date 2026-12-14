from importlib import import_module

from django.apps import apps
from django.test import TestCase

from .models import Book, Capture, ManualQuote, Source


mig_0007 = import_module("books.migrations.0007_migrate_notes_and_sources")


class CaptureAndSourceMigrationTests(TestCase):
    def test_data_migration_preserves_order_metadata_is_idempotent_and_reversible(self):
        book = Book.objects.create(
            title="Migrated Book",
            author="K. Author",
            file_name="m.pdf",
            pdf="pdfs/m.pdf",
            total_pages=50,
            notes=[
                {
                    "id": "legacy-1",
                    "quote": "First quote",
                    "note": "First note",
                    "page": 4,
                    "tags": ["memory", "voice"],
                    "status": "mastered",
                    "reviewCount": 3,
                    "createdAt": "2024-01-01T00:00:00Z",
                },
                {
                    "id": "legacy-2",
                    "quote": "Second quote",
                    "note": "Second note",
                    "page": 12,
                    "tags": ["power"],
                    "status": "learning",
                    "reviewCount": 1,
                    "createdAt": "2024-01-02T00:00:00Z",
                },
            ],
        )

        mig_0007.forwards(apps, None)
        # Running forwards a second time must be idempotent
        mig_0007.forwards(apps, None)

        captures = list(Capture.objects.filter(book=book).order_by("position"))
        self.assertEqual([c.id for c in captures], ["legacy-1", "legacy-2"])
        self.assertEqual(captures[0].status, "mastered")
        self.assertEqual(captures[0].review_count, 3)
        self.assertEqual(captures[0].tags, ["memory", "voice"])
        self.assertEqual(captures[0].created_at, "2024-01-01T00:00:00Z")

        # API shape unchanged
        resp = self.client.get(f"/api/books/{book.id}/")
        self.assertEqual(resp.status_code, 200)
        notes = resp.json()["book"]["notes"]
        self.assertEqual([n["id"] for n in notes], ["legacy-1", "legacy-2"])

        # Reverse migration restores Book.notes and clears Capture rows
        book.notes = []
        book.save(update_fields=["notes"])
        mig_0007.backwards(apps, None)
        self.assertEqual(Capture.objects.count(), 0)
        book.refresh_from_db()
        self.assertEqual([n["id"] for n in book.notes], ["legacy-1", "legacy-2"])

    def test_source_normalization_and_bibliographic_fields(self):
        r1 = self.client.post(
            "/api/manual-quotes/",
            {"quote": "Line A", "sourceTitle": "The Human Condition", "author": "Hannah Arendt", "year": "1958"},
            content_type="application/json",
        )
        r2 = self.client.post(
            "/api/manual-quotes/",
            {"quote": "Line B", "sourceTitle": "The Human Condition", "author": "Hannah Arendt"},
            content_type="application/json",
        )
        self.assertEqual(r1.status_code, 201)
        self.assertEqual(r2.status_code, 201)
        self.assertEqual(Source.objects.count(), 1)
        q1 = r1.json()["quote"]
        q2 = r2.json()["quote"]
        self.assertEqual(q1["sourceId"], q2["sourceId"])
        self.assertEqual(q1["year"], "1958")

        # Patch source bibliographic metadata
        sid = q1["sourceId"]
        patch = self.client.patch(
            f"/api/sources/{sid}/",
            {"publisher": "University of Chicago Press", "place": "Chicago", "color": "cover-plum"},
            content_type="application/json",
        )
        self.assertEqual(patch.status_code, 200)
        src = patch.json()["source"]
        self.assertEqual(src["publisher"], "University of Chicago Press")
        self.assertEqual(src["color"], "cover-plum")
        self.assertEqual(ManualQuote.objects.get(id=q1["id"]).source_id, Source.objects.first().id)
