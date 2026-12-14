"""Backup v3 export (JSON + full ZIP) and safe conflict-preserving restore."""

from __future__ import annotations

import io
import json
import uuid
import zipfile
from pathlib import Path

from django.db import transaction
from django.http import HttpResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt

from .models import Book, Capture, ManualQuote, SOURCE_COLORS, Source, SynthesisCluster, WritingDocument
from .synthesis_views import cluster_fields, serialize_cluster
from .citations import content_has_inline_citation
from .views import (
    BIBLIO_FIELDS,
    clean_text,
    json_body_or_error,
    json_response,
    options_response,
    parse_positive_int,
    parse_review_count,
    sync_book_notes_from_captures,
)
from .writing_views import (
    manual_fields,
    record_id,
    resolve_or_create_source,
    serialize_document,
    serialize_manual,
    serialize_source,
    valid_content,
)


MAX_BACKUP_BYTES = 50 * 1024 * 1024


def build_backup_payload(request=None) -> dict:
    books_data = []
    for book in Book.objects.all():
        captures = list(book.captures.all())
        notes = [c.to_dict() for c in captures] if captures else (book.notes if isinstance(book.notes, list) else [])
        entry = {
            "id": str(book.id),
            "title": book.title,
            "author": book.author or "",
            "fileName": book.file_name or "",
            "totalPages": book.total_pages or 1,
            "currentPage": book.current_page or 1,
            "cover": book.cover or "PDF",
            "color": book.color or "cover-teal",
            "uploadedAt": book.uploaded_at.isoformat() if book.uploaded_at else "",
            "updatedAt": book.updated_at.isoformat() if book.updated_at else "",
            "notes": notes,
            "readingActivity": book.reading_activity if isinstance(book.reading_activity, list) else [],
            "readingDates": book.reading_dates if isinstance(book.reading_dates, list) else [],
            "hasPdf": bool(book.pdf and book.pdf.name),
        }
        for json_key, model_field, _ in BIBLIO_FIELDS:
            entry[json_key] = getattr(book, model_field, "") or ""
        books_data.append(entry)

    return {
        "app": "QuoteBook",
        "version": 3,
        "exportedAt": timezone.now().isoformat(),
        "note": "Contains documents, quote snapshots, captures, manual quotes, sources, and reading metadata.",
        "books": books_data,
        "sources": [serialize_source(s) for s in Source.objects.all()],
        "documents": [serialize_document(d) for d in WritingDocument.objects.all()],
        "manualQuotes": [serialize_manual(q) for q in ManualQuote.objects.select_related("source").all()],
        "synthesisClusters": [serialize_cluster(c) for c in SynthesisCluster.objects.all()],
        "projects": [],
    }


def _convert_legacy_project(project: dict, quote_lookup: dict) -> dict | None:
    if not isinstance(project, dict):
        return None
    proj_id = record_id(project.get("id"))
    name = clean_text(project.get("name"), 160)
    if not proj_id or not name:
        return None
    refs = project.get("quoteRefs") if isinstance(project.get("quoteRefs"), list) else []
    blocks = []
    for ref in refs:
        if not isinstance(ref, dict):
            continue
        book_id = str(ref.get("bookId") or "")
        quote_id = str(ref.get("quoteId") or "")
        key = f"pdf:{book_id}:{quote_id}"
        found = quote_lookup.get(key)
        if found:
            attrs = {
                "key": key,
                "quoteId": quote_id,
                "bookId": book_id,
                "kind": "pdf",
                "quote": found["quote"],
                "note": found.get("note") or "",
                "sourceTitle": found.get("sourceTitle") or "",
                "author": found.get("author") or "",
                "page": found.get("page"),
                "missing": False,
            }
        else:
            attrs = {
                "key": key,
                "quoteId": quote_id,
                "bookId": book_id,
                "kind": "pdf",
                "quote": "[Source no longer available]",
                "note": "",
                "sourceTitle": "Missing source",
                "author": "",
                "page": None,
                "missing": True,
            }
        blocks.append({"type": "sourcedQuote", "attrs": attrs})
    blocks.append({"type": "paragraph"})
    return {
        "id": str(proj_id),
        "title": name,
        "content": {"type": "doc", "content": blocks},
        "schemaVersion": 1,
    }


def validate_backup_payload(data: dict) -> str | None:
    if not isinstance(data, dict):
        return "Backup must be a JSON object."
    version = data.get("version")
    if version not in (1, 2, 3):
        return "Unsupported backup version. Expected version 1, 2, or 3."
    if data.get("app") and data.get("app") != "QuoteBook":
        return "Backup file is not a QuoteBook backup."
    for key in ("books", "documents", "manualQuotes", "sources", "synthesisClusters", "projects"):
        if key in data and not isinstance(data[key], list):
            return f"Backup field '{key}' must be a list."
    return None


def _same_capture(cap, book_id, quote, note, page) -> bool:
    return str(cap.book_id) == str(book_id) and cap.quote == quote and (cap.note or "") == (note or "") and cap.page == page


def _same_manual(mq, fields) -> bool:
    return all((getattr(mq, key) or "") == (value or "") for key, value in fields.items() if hasattr(mq, key))


def _comparable_items(items) -> list:
    """Cluster items without derived fields (`missing` is computed on export)."""
    cleaned = []
    for item in items or []:
        if not isinstance(item, dict):
            continue
        snapshot = item.get("snapshot") if isinstance(item.get("snapshot"), dict) else {}
        snapshot = {k: v for k, v in snapshot.items() if k != "missing"}
        cleaned.append({**{k: v for k, v in item.items() if k != "missing"}, "snapshot": snapshot})
    return cleaned


def _same_cluster(cluster, fields, title) -> bool:
    return (
        cluster.title == title
        and (cluster.claim_note or "") == (fields.get("claim_note") or "")
        and _comparable_items(cluster.items) == _comparable_items(fields["items"])
    )


def apply_backup_restore(data: dict, dry_run: bool = False) -> dict:
    summary = {
        "added": {"books": 0, "captures": 0, "sources": 0, "manualQuotes": 0, "documents": 0, "synthesisClusters": 0},
        "unchanged": {"books": 0, "captures": 0, "sources": 0, "manualQuotes": 0, "documents": 0, "synthesisClusters": 0},
        "conflicts": {"captures": 0, "manualQuotes": 0, "documents": 0, "synthesisClusters": 0},
        "conflictCopies": [],
    }

    quote_lookup = {}

    def _run():
        # 1. Sources
        source_id_map = {}
        for raw_src in data.get("sources") or []:
            if not isinstance(raw_src, dict):
                continue
            title = clean_text(raw_src.get("title"), 160)
            if not title:
                continue
            author = clean_text(raw_src.get("author"), 120)
            sid = record_id(raw_src.get("id"))
            existing = (Source.objects.filter(id=sid).first() if sid else None) or Source.objects.filter(title=title, author=author).first()
            if existing:
                summary["unchanged"]["sources"] += 1
                source_id_map[str(raw_src.get("id") or "")] = existing
            else:
                summary["added"]["sources"] += 1
                if not dry_run:
                    color = raw_src.get("color") if raw_src.get("color") in SOURCE_COLORS else "cover-teal"
                    kwargs = {"title": title, "author": author, "color": color}
                    if sid:
                        kwargs["id"] = sid
                    for json_key, model_field, limit in BIBLIO_FIELDS:
                        if json_key in raw_src:
                            kwargs[model_field] = clean_text(raw_src.get(json_key), limit)
                    created = Source.objects.create(**kwargs)
                    source_id_map[str(created.id)] = created

        # 2. Books & Captures (books without PDF files restore with pdf=None)
        for raw_book in data.get("books") or []:
            if not isinstance(raw_book, dict):
                continue
            bid = record_id(raw_book.get("id"))
            title = clean_text(raw_book.get("title"), 160)
            if not bid or not title:
                continue
            author = clean_text(raw_book.get("author"), 120)
            total_pages, _ = parse_positive_int(raw_book.get("totalPages"), "totalPages", default=1)
            total_pages = total_pages or 1
            current_page, _ = parse_positive_int(raw_book.get("currentPage"), "currentPage", default=1)
            current_page = min(current_page or 1, total_pages)

            book = Book.objects.filter(id=bid).first()
            if book:
                summary["unchanged"]["books"] += 1
            else:
                summary["added"]["books"] += 1
                if not dry_run:
                    color = raw_book.get("color") if raw_book.get("color") in SOURCE_COLORS else "cover-teal"
                    kwargs = {
                        "id": bid,
                        "title": title,
                        "author": author,
                        "file_name": clean_text(raw_book.get("fileName"), 255),
                        "total_pages": total_pages,
                        "current_page": current_page,
                        "cover": clean_text(raw_book.get("cover") or "PDF", 12) or "PDF",
                        "color": color,
                        "reading_activity": raw_book.get("readingActivity") if isinstance(raw_book.get("readingActivity"), list) else [],
                        "reading_dates": raw_book.get("readingDates") if isinstance(raw_book.get("readingDates"), list) else [],
                        "pdf": None,
                    }
                    for json_key, model_field, limit in BIBLIO_FIELDS:
                        if json_key in raw_book:
                            kwargs[model_field] = clean_text(raw_book.get(json_key), limit)
                    book = Book.objects.create(**kwargs)

            notes = raw_book.get("notes") if isinstance(raw_book.get("notes"), list) else []
            for idx, raw_cap in enumerate(notes):
                if not isinstance(raw_cap, dict):
                    continue
                quote_text = clean_text(raw_cap.get("quote"))
                if not quote_text:
                    continue
                cap_id = clean_text(raw_cap.get("id"), 64) or str(uuid.uuid4())
                page, _ = parse_positive_int(raw_cap.get("page"), "page", default=1)
                page = min(page or 1, total_pages)
                quote_lookup[f"pdf:{bid}:{cap_id}"] = {
                    "quote": quote_text,
                    "note": clean_text(raw_cap.get("note")),
                    "sourceTitle": title,
                    "author": author,
                    "page": page,
                }
                existing_cap = Capture.objects.filter(id=cap_id).first()
                if existing_cap and _same_capture(existing_cap, bid, quote_text, clean_text(raw_cap.get("note")), page):
                    summary["unchanged"]["captures"] += 1
                elif existing_cap and Capture.objects.filter(
                    book_id=bid, quote=quote_text, note=clean_text(raw_cap.get("note")), page=page
                ).exists():
                    # A restored copy from an earlier import of this same backup.
                    summary["unchanged"]["captures"] += 1
                else:
                    if existing_cap:
                        # Same id, different content (or another book): keep both.
                        summary["conflicts"]["captures"] += 1
                        cap_id = str(uuid.uuid4())
                    else:
                        summary["added"]["captures"] += 1
                    if not dry_run and book is not None:
                        tags = raw_cap.get("tags") if isinstance(raw_cap.get("tags"), list) else []
                        Capture.objects.create(
                            id=cap_id,
                            book=book,
                            quote=quote_text,
                            note=clean_text(raw_cap.get("note")),
                            tags=[clean_text(t, 32) for t in tags if clean_text(t)][:8],
                            page=page,
                            status=clean_text(raw_cap.get("status") or "new", 24) or "new",
                            review_count=parse_review_count(raw_cap.get("reviewCount")),
                            last_reviewed_at=clean_text(raw_cap.get("lastReviewedAt"), 64),
                            mastered_at=clean_text(raw_cap.get("masteredAt"), 64),
                            anchor=raw_cap.get("anchor") if isinstance(raw_cap.get("anchor"), dict) else None,
                            position=idx,
                            created_at=clean_text(raw_cap.get("createdAt"), 64) or timezone.now().isoformat(),
                            updated_at=clean_text(raw_cap.get("updatedAt"), 64),
                        )
            if not dry_run and book is not None:
                sync_book_notes_from_captures(book)

        # 3. Manual Quotes
        for raw_mq in data.get("manualQuotes") or []:
            if not isinstance(raw_mq, dict):
                continue
            qid = record_id(raw_mq.get("id"))
            fields, err = manual_fields(raw_mq)
            if not qid or err or not fields.get("quote"):
                continue
            existing_mq = ManualQuote.objects.filter(id=qid).first()
            if existing_mq and _same_manual(existing_mq, fields):
                summary["unchanged"]["manualQuotes"] += 1
            elif existing_mq and any(_same_manual(mq, fields) for mq in ManualQuote.objects.filter(quote=fields["quote"]).exclude(id=qid)):
                summary["unchanged"]["manualQuotes"] += 1
            else:
                if existing_mq:
                    summary["conflicts"]["manualQuotes"] += 1
                    qid = uuid.uuid4()
                else:
                    summary["added"]["manualQuotes"] += 1
                if not dry_run:
                    src = source_id_map.get(str(raw_mq.get("sourceId") or ""))
                    if src is None and fields.get("source_title"):
                        src = resolve_or_create_source(fields.get("source_title", ""), fields.get("author", ""))
                    ManualQuote.objects.create(id=qid, source=src, **fields)

        # 4. Documents (including legacy v1/v2 projects converted to documents)
        docs_to_restore = list(data.get("documents") or [])
        seen_doc_ids = {str(d.get("id")) for d in docs_to_restore if isinstance(d, dict) and d.get("id")}
        for raw_proj in data.get("projects") or []:
            converted = _convert_legacy_project(raw_proj, quote_lookup)
            if converted and converted["id"] not in seen_doc_ids:
                docs_to_restore.append(converted)
                seen_doc_ids.add(converted["id"])

        for raw_doc in docs_to_restore:
            if not isinstance(raw_doc, dict):
                continue
            did = record_id(raw_doc.get("id"))
            title = clean_text(raw_doc.get("title"), 160) or "Untitled document"
            content = raw_doc.get("content")
            if not did or not valid_content(content):
                continue
            schema_version = raw_doc.get("schemaVersion", 1)
            if schema_version not in (1, 2):
                schema_version = 1
            if content_has_inline_citation(content):
                schema_version = 2

            existing_doc = WritingDocument.objects.filter(id=did).first()
            if existing_doc is None:
                summary["added"]["documents"] += 1
                if not dry_run:
                    WritingDocument.objects.create(
                        id=did,
                        title=title,
                        content=content,
                        schema_version=schema_version,
                    )
            elif existing_doc.title == title and existing_doc.content == content:
                summary["unchanged"]["documents"] += 1
            elif WritingDocument.objects.filter(title=clean_text(f"{title} (restored copy)", 160), content=content).exists():
                # This conflict was already preserved by an earlier import.
                summary["unchanged"]["documents"] += 1
            else:
                # Same ID but different content: preserve BOTH by creating a recovered copy!
                summary["conflicts"]["documents"] += 1
                copy_title = clean_text(f"{title} (restored copy)", 160)
                if not dry_run:
                    created_copy = WritingDocument.objects.create(
                        id=uuid.uuid4(),
                        title=copy_title,
                        content=content,
                        schema_version=schema_version,
                    )
                    summary["conflictCopies"].append({"originalId": str(did), "copyId": str(created_copy.id), "title": copy_title})
                else:
                    summary["conflictCopies"].append({"originalId": str(did), "title": copy_title})

        # 5. Synthesis Clusters
        for raw_cluster in data.get("synthesisClusters") or []:
            if not isinstance(raw_cluster, dict):
                continue
            cid = record_id(raw_cluster.get("id"))
            fields, err = cluster_fields(raw_cluster, require_all=True)
            if not cid or err:
                continue
            existing_cluster = SynthesisCluster.objects.filter(id=cid).first()
            if existing_cluster is None:
                summary["added"]["synthesisClusters"] += 1
                if not dry_run:
                    SynthesisCluster.objects.create(id=cid, **fields)
            elif _same_cluster(existing_cluster, fields, fields["title"]):
                summary["unchanged"]["synthesisClusters"] += 1
            elif any(
                _same_cluster(c, fields, clean_text(f"{fields['title']} (restored copy)", 160))
                for c in SynthesisCluster.objects.exclude(id=cid)
            ):
                summary["unchanged"]["synthesisClusters"] += 1
            else:
                summary["conflicts"]["synthesisClusters"] += 1
                if not dry_run:
                    copy_fields = {**fields, "title": clean_text(f"{fields['title']} (restored copy)", 160)}
                    SynthesisCluster.objects.create(id=uuid.uuid4(), **copy_fields)

    if dry_run:
        _run()
    else:
        with transaction.atomic():
            _run()

    return summary


@csrf_exempt
def backup_export(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method != "GET":
        return json_response({"error": "Method not allowed."}, status=405)
    return json_response(build_backup_payload(request))


@csrf_exempt
def backup_export_zip(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method != "GET":
        return json_response({"error": "Method not allowed."}, status=405)

    payload = build_backup_payload(request)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("quotebook-backup.json", json.dumps(payload, indent=2))
        for book in Book.objects.all():
            if book.pdf and book.pdf.name:
                try:
                    pdf_path = Path(book.pdf.path)
                    if pdf_path.is_file():
                        zf.write(pdf_path, arcname=f"pdfs/{book.id}.pdf")
                except (OSError, ValueError):
                    continue
    response = HttpResponse(buf.getvalue(), content_type="application/zip")
    response["Content-Disposition"] = 'attachment; filename="quotebook-full-backup.zip"'
    return response


@csrf_exempt
def backup_restore(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)

    try:
        declared = int(request.META.get("CONTENT_LENGTH") or 0)
    except ValueError:
        declared = 0
    if declared > MAX_BACKUP_BYTES or len(request.body) > MAX_BACKUP_BYTES:
        return json_response({"error": "Backup exceeds the 50 MB limit."}, status=413)

    data, err_resp = json_body_or_error(request)
    if err_resp:
        return err_resp

    validation_error = validate_backup_payload(data)
    if validation_error:
        return json_response({"error": validation_error}, status=400)

    dry_run = request.GET.get("dry_run") in ("1", "true", "yes")
    summary = apply_backup_restore(data, dry_run=dry_run)
    return json_response({"dryRun": dry_run, "summary": summary})
