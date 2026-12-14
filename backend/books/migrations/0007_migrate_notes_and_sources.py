import uuid

from django.db import migrations


COLORS = ("cover-teal", "cover-gold", "cover-coral", "cover-plum", "cover-slate")


def forwards(apps, schema_editor):
    Book = apps.get_model("books", "Book")
    Capture = apps.get_model("books", "Capture")
    Source = apps.get_model("books", "Source")
    ManualQuote = apps.get_model("books", "ManualQuote")

    for book in Book.objects.all():
        notes = book.notes if isinstance(book.notes, list) else []
        for idx, item in enumerate(notes):
            if not isinstance(item, dict):
                continue
            quote_text = str(item.get("quote") or "").strip()
            if not quote_text:
                continue
            capture_id = str(item.get("id") or uuid.uuid4())
            try:
                page = max(int(item.get("page") or 1), 1)
            except (TypeError, ValueError):
                page = 1
            try:
                review_count = max(int(item.get("reviewCount") or 0), 0)
            except (TypeError, ValueError):
                review_count = 0
            tags = item.get("tags") if isinstance(item.get("tags"), list) else []
            Capture.objects.update_or_create(
                id=capture_id,
                defaults={
                    "book": book,
                    "quote": quote_text,
                    "note": str(item.get("note") or ""),
                    "tags": tags,
                    "page": page,
                    "status": str(item.get("status") or "new")[:24],
                    "review_count": review_count,
                    "last_reviewed_at": str(item.get("lastReviewedAt") or "")[:64],
                    "mastered_at": str(item.get("masteredAt") or "")[:64],
                    "anchor": item.get("anchor") if isinstance(item.get("anchor"), dict) else None,
                    "position": idx,
                    "created_at": str(item.get("createdAt") or "")[:64],
                    "updated_at": str(item.get("updatedAt") or "")[:64],
                },
            )

    source_cache = {}
    color_idx = 0
    for quote in ManualQuote.objects.all().order_by("created_at"):
        title = (quote.source_title or "").strip()
        if not title:
            continue
        author = (quote.author or "").strip()
        key = (title, author)
        source = source_cache.get(key)
        if source is None:
            source = Source.objects.filter(title=title, author=author).first()
            if source is None:
                source = Source.objects.create(
                    title=title,
                    author=author,
                    color=COLORS[color_idx % len(COLORS)],
                )
                color_idx += 1
            source_cache[key] = source
        if quote.source_id != source.id:
            quote.source = source
            quote.save(update_fields=["source"])


def backwards(apps, schema_editor):
    Book = apps.get_model("books", "Book")
    Capture = apps.get_model("books", "Capture")
    ManualQuote = apps.get_model("books", "ManualQuote")

    for book in Book.objects.all():
        rows = list(Capture.objects.filter(book=book).order_by("position", "-created_at"))
        notes = []
        for row in rows:
            entry = {
                "id": str(row.id),
                "quote": row.quote,
                "note": row.note,
                "tags": row.tags if isinstance(row.tags, list) else [],
                "page": row.page,
                "status": row.status or "new",
                "reviewCount": int(row.review_count or 0),
                "lastReviewedAt": row.last_reviewed_at or "",
                "masteredAt": row.mastered_at or "",
                "createdAt": row.created_at or "",
            }
            if row.updated_at:
                entry["updatedAt"] = row.updated_at
            if row.anchor is not None:
                entry["anchor"] = row.anchor
            notes.append(entry)
        if rows:
            book.notes = notes
            book.save(update_fields=["notes"])

    Capture.objects.all().delete()
    ManualQuote.objects.update(source=None)


class Migration(migrations.Migration):

    dependencies = [
        ("books", "0006_captures_sources_biblio"),
    ]

    operations = [
        migrations.RunPython(forwards, backwards),
    ]
