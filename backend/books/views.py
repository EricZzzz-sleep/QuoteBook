import json
import re
import uuid
from datetime import date
from pathlib import Path

from django.conf import settings
from django.db import transaction
from django.http import JsonResponse
from django.utils import timezone
from django.views.decorators.csrf import csrf_exempt

from .models import Book, Capture, SOURCE_COLORS


CAPTURE_FIELDS = {
    "notes": {"quote", "note", "page", "tags", "anchor"},
    "vocabulary": {"word", "translation", "page"},
    "summaries": {"summary", "page"},
}
CAPTURE_REQUIRED_FIELDS = {
    "notes": "quote",
    "vocabulary": "word",
    "summaries": "summary",
}
QUOTE_REVIEW_STATUSES = {"new", "learning", "mastered"}
COVER_IMAGE_RE = re.compile(r"^data:image/(?:jpeg|png|webp);base64,[A-Za-z0-9+/=\s]+$")
MAX_COVER_IMAGE_BYTES = 512 * 1024

BIBLIO_FIELDS = (
    ("year", "year", 16),
    ("publisher", "publisher", 160),
    ("place", "place", 120),
    ("edition", "edition", 64),
    ("translator", "translator", 120),
    ("containerTitle", "container_title", 160),
    ("url", "url", 500),
    ("doi", "doi", 120),
)


def json_response(data, status=200):
    return JsonResponse(data, status=status)


def options_response():
    return JsonResponse({})


def parse_json_body(request):
    content_type = (request.content_type or "").split(";", 1)[0].strip().lower()
    if request.method in {"POST", "PATCH", "PUT"} and content_type != "application/json":
        return None, ("Content-Type must be application/json.", 415)
    if not request.body:
        return {}, None
    try:
        return json.loads(request.body.decode("utf-8")), None
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None, ("Request body must be valid JSON.", 400)


def json_body_or_error(request):
    data, err = parse_json_body(request)
    if err is not None:
        message, status = err
        return None, json_response({"error": message}, status=status)
    if not isinstance(data, dict):
        return None, json_response({"error": "Request body must be a JSON object."}, status=400)
    return data, None


def parse_positive_int(value, field_name, default=None):
    if value in (None, ""):
        return default, None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None, f"{field_name} must be a positive integer."
    if parsed < 1:
        return None, f"{field_name} must be a positive integer."
    return parsed, None


def parse_nonnegative_int(value, field_name, default=0):
    if value in (None, ""):
        return default, None
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return None, f"{field_name} must be a non-negative integer."
    if parsed < 0:
        return None, f"{field_name} must be a non-negative integer."
    return parsed, None


def parse_book_id(book_id):
    try:
        return uuid.UUID(str(book_id)), None
    except (TypeError, ValueError):
        return None, "Book id must be a valid UUID."


def sanitize_pdf_filename(raw_name: str) -> str:
    leaf = re.split(r"[/\\]", str(raw_name or ""))[-1]
    leaf = leaf.replace("..", "")
    # Keep letters/digits of any script (e.g. 红楼梦.pdf); drop control chars and
    # anything that could act as a path or shell metacharacter.
    cleaned = re.sub(r"[^\w.\- ]+", "_", leaf, flags=re.UNICODE).strip(" .")
    if not cleaned:
        cleaned = "document.pdf"
    if not cleaned.lower().endswith(".pdf"):
        cleaned = f"{cleaned}.pdf"
    return cleaned[:200]


def validate_cover_image(value: str):
    if not value:
        return "", None
    raw = str(value).strip()
    if not raw:
        return "", None
    if len(raw.encode("utf-8")) > MAX_COVER_IMAGE_BYTES:
        return None, "coverImage exceeds the 512 KB limit."
    if not COVER_IMAGE_RE.match(raw):
        return None, "coverImage must be a base64-encoded JPEG, PNG, or WebP data URI."
    return raw, None


def validate_anchor(value):
    if value is None:
        return None, None
    if not isinstance(value, dict):
        return None, "anchor must be a JSON object."
    result = {}
    if "rects" in value:
        rects = value["rects"]
        if not isinstance(rects, list) or len(rects) > 64:
            return None, "anchor.rects must be a list of up to 64 rectangles."
        clean_rects = []
        for rect in rects:
            if not isinstance(rect, dict):
                return None, "Each anchor rect must be an object."
            try:
                page = int(rect.get("page", 1))
                x = float(rect["x"])
                y = float(rect["y"])
                w = float(rect["w"])
                h = float(rect["h"])
            except (KeyError, TypeError, ValueError):
                return None, "Invalid anchor rect coordinates."
            if page < 1 or not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 and 0.0 <= w <= 1.0 and 0.0 <= h <= 1.0):
                return None, "Anchor rect coordinates must be normalized in [0, 1]."
            clean_rects.append({"page": page, "x": round(x, 6), "y": round(y, 6), "w": round(w, 6), "h": round(h, 6)})
        result["rects"] = clean_rects
    if "textQuote" in value and value["textQuote"] is not None:
        tq = value["textQuote"]
        if not isinstance(tq, dict):
            return None, "anchor.textQuote must be an object."
        result["textQuote"] = {
            "exact": clean_text(tq.get("exact"), 2000),
            "prefix": clean_text(tq.get("prefix"), 200),
            "suffix": clean_text(tq.get("suffix"), 200),
        }
    return result, None


def safe_remove_media_file(file_path: str | None) -> None:
    if not file_path:
        return
    try:
        media_root = Path(settings.MEDIA_ROOT).resolve()
        candidate = Path(file_path).resolve()
        if candidate.is_relative_to(media_root) and candidate.is_file():
            candidate.unlink(missing_ok=True)
    except OSError:
        pass


# Longest passage a quote may hold. Snapshots in drafts, inline citations and
# synthesis cards accept the same length, so any saved quote can be cited.
MAX_QUOTE_CHARS = 50_000
QUOTE_TOO_LONG = f"Quotes and notes can be up to {MAX_QUOTE_CHARS:,} characters."


def clean_text(value, max_length=None):
    cleaned = str(value or "").strip()
    if max_length:
        return cleaned[:max_length]
    return cleaned


def local_date_string(value):
    if not value:
        return ""
    return timezone.localtime(value).date().isoformat()


def add_reading_date(book, value=None):
    date_value = local_date_string(value or timezone.now())
    dates = book.reading_dates if isinstance(book.reading_dates, list) else []
    if date_value and date_value not in dates:
        dates.append(date_value)
    book.reading_dates = sorted(dates)


def merge_reading_activity(book, data):
    if not isinstance(data, dict):
        return "Activity must be a JSON object."

    date_value = clean_text(data.get("date") or local_date_string(timezone.now()), 10)
    try:
        date.fromisoformat(date_value)
    except (TypeError, ValueError):
        return "date must use YYYY-MM-DD format."

    seconds_read, error = parse_nonnegative_int(data.get("secondsRead"), "secondsRead")
    if error:
        return error
    pages_read, error = parse_nonnegative_int(data.get("pagesRead"), "pagesRead")
    if error:
        return error
    quotes_saved, error = parse_nonnegative_int(data.get("quotesSaved"), "quotesSaved")
    if error:
        return error

    if seconds_read == 0 and pages_read == 0 and quotes_saved == 0:
        return None

    activity = book.reading_activity if isinstance(book.reading_activity, list) else []
    existing = None
    next_activity = []
    for entry in activity:
        if not isinstance(entry, dict):
            continue
        if entry.get("date") == date_value:
            existing = {
                "date": date_value,
                "secondsRead": int(entry.get("secondsRead") or 0),
                "pagesRead": int(entry.get("pagesRead") or 0),
                "quotesSaved": int(entry.get("quotesSaved") or 0),
            }
        else:
            next_activity.append(entry)

    existing = existing or {"date": date_value, "secondsRead": 0, "pagesRead": 0, "quotesSaved": 0}
    existing["secondsRead"] += seconds_read
    existing["pagesRead"] += pages_read
    existing["quotesSaved"] += quotes_saved
    next_activity.append(existing)
    book.reading_activity = sorted(next_activity, key=lambda entry: entry.get("date", ""))
    return None


def ensure_legacy_notes_synced_to_captures(book: Book) -> None:
    """If a book was created directly with Book.notes JSON (e.g., legacy or unit tests), backfill Capture rows."""
    notes = book.notes if isinstance(book.notes, list) else []
    if not notes or book.captures.exists():
        return
    for idx, item in enumerate(notes):
        if not isinstance(item, dict):
            continue
        quote_text = clean_text(item.get("quote"))
        if not quote_text:
            continue
        cap_id = clean_text(item.get("id"), 64) or str(uuid.uuid4())
        page, _ = parse_positive_int(item.get("page"), "page", default=1)
        Capture.objects.update_or_create(
            id=cap_id,
            defaults={
                "book": book,
                "quote": quote_text,
                "note": clean_text(item.get("note")),
                "tags": item.get("tags") if isinstance(item.get("tags"), list) else [],
                "page": min(page or 1, max(book.total_pages or 1, 1)),
                "status": clean_text(item.get("status") or "new", 24) or "new",
                "review_count": parse_review_count(item.get("reviewCount")),
                "last_reviewed_at": clean_text(item.get("lastReviewedAt"), 64),
                "mastered_at": clean_text(item.get("masteredAt"), 64),
                "anchor": item.get("anchor") if isinstance(item.get("anchor"), dict) else None,
                "position": idx,
                "created_at": clean_text(item.get("createdAt"), 64),
                "updated_at": clean_text(item.get("updatedAt"), 64),
            },
        )


def sync_book_notes_from_captures(book: Book) -> list[dict]:
    """Keep Book.notes JSON mirrored from Capture table for one compatibility release."""
    rows = list(Capture.objects.filter(book=book).order_by("position", "-created_at"))
    serialized = [row.to_dict() for row in rows]
    book.notes = serialized
    book.save(update_fields=["notes", "updated_at"])
    return serialized


def serialize_book(book, request):
    captures = list(book.captures.all())
    if captures:
        notes_list = [cap.to_dict() for cap in captures]
    else:
        notes_list = book.notes if isinstance(book.notes, list) else []

    has_pdf = bool(book.pdf and book.pdf.name)
    data = {
        "id": str(book.id),
        "title": book.title,
        "author": book.author,
        "fileName": book.file_name,
        "fileSize": book.file_size,
        "fileType": book.file_type,
        "pdfUrl": request.build_absolute_uri(book.pdf.url) if has_pdf else "",
        "hasPdf": has_pdf,
        "totalPages": book.total_pages,
        "currentPage": book.current_page,
        "uploadedAt": book.uploaded_at.isoformat(),
        "updatedAt": book.updated_at.isoformat(),
        "notes": notes_list,
        "vocabulary": book.vocabulary,
        "summaries": book.summaries,
        "lastReadAt": book.last_read_at.isoformat() if book.last_read_at else "",
        "readingDates": book.reading_dates if isinstance(book.reading_dates, list) else [],
        "readingActivity": book.reading_activity if isinstance(book.reading_activity, list) else [],
        "cover": book.cover,
        "coverImage": book.cover_image,
        "color": book.color,
        "storageMode": "backend",
    }
    for json_key, model_field, _ in BIBLIO_FIELDS:
        data[json_key] = getattr(book, model_field, "") or ""
    return data


def count_captures(book):
    cap_count = book.captures.count()
    if cap_count:
        return cap_count
    return len(book.notes) if isinstance(book.notes, list) else 0


def parse_review_count(value):
    try:
        count = int(value or 0)
    except (TypeError, ValueError):
        return 0
    return max(count, 0)


def validate_uploaded_pdf(uploaded_pdf):
    if not uploaded_pdf:
        return None, json_response({"error": "Missing PDF file."}, status=400)
    max_bytes = getattr(settings, "QUOTEBOOK_MAX_UPLOAD_BYTES", 300 * 1024 * 1024)
    if uploaded_pdf.size > max_bytes:
        return None, json_response({"error": "PDF file exceeds the maximum upload size."}, status=413)
    if uploaded_pdf.content_type and uploaded_pdf.content_type != "application/pdf":
        return None, json_response({"error": "Only PDF files are allowed."}, status=400)
    if not uploaded_pdf.name.lower().endswith(".pdf"):
        return None, json_response({"error": "Only PDF files are allowed."}, status=400)
    header = uploaded_pdf.read(5)
    uploaded_pdf.seek(0)
    if header != b"%PDF-":
        return None, json_response({"error": "Only valid PDF files are allowed."}, status=400)
    safe_name = sanitize_pdf_filename(uploaded_pdf.name)
    uploaded_pdf.name = safe_name
    return safe_name, None


@csrf_exempt
def library_stats(request):
    if request.method == "OPTIONS":
        return options_response()

    if request.method != "GET":
        return json_response({"error": "Method not allowed."}, status=405)

    books = list(Book.objects.prefetch_related("captures").all())
    stats = {
        "books": len(books),
        "pagesRead": sum(book.current_page or 0 for book in books),
        "quotes": sum(count_captures(book) for book in books),
    }
    return json_response({"stats": stats})


@csrf_exempt
def books_collection(request):
    if request.method == "OPTIONS":
        return options_response()

    if request.method == "GET":
        books = [serialize_book(book, request) for book in Book.objects.prefetch_related("captures").all()]
        return json_response({"books": books})

    if request.method == "POST":
        uploaded_pdf = request.FILES.get("pdf")
        safe_name, pdf_error = validate_uploaded_pdf(uploaded_pdf)
        if pdf_error:
            return pdf_error

        total_pages, error = parse_positive_int(request.POST.get("totalPages"), "totalPages", default=1)
        if error:
            return json_response({"error": error}, status=400)

        cover_image, cover_error = validate_cover_image(request.POST.get("coverImage", ""))
        if cover_error:
            return json_response({"error": cover_error}, status=400)

        title = clean_text(request.POST.get("title") or safe_name.rsplit(".", 1)[0], 160)
        if not title:
            return json_response({"error": "Title is required."}, status=400)

        color = clean_text(request.POST.get("color"), 40)
        if color not in SOURCE_COLORS:
            color = SOURCE_COLORS[Book.objects.count() % len(SOURCE_COLORS)]

        extra = {}
        for json_key, model_field, limit in BIBLIO_FIELDS:
            if json_key in request.POST:
                extra[model_field] = clean_text(request.POST.get(json_key), limit)

        book = Book.objects.create(
            title=title,
            author=clean_text(request.POST.get("author", ""), 120),
            file_name=safe_name,
            file_size=uploaded_pdf.size,
            file_type=uploaded_pdf.content_type or "application/pdf",
            pdf=uploaded_pdf,
            total_pages=total_pages,
            current_page=1,
            cover=clean_text(request.POST.get("cover") or "PDF", 12) or "PDF",
            cover_image=cover_image,
            color=color,
            **extra,
        )
        return json_response({"book": serialize_book(book, request)}, status=201)

    return json_response({"error": "Method not allowed."}, status=405)


@csrf_exempt
def book_detail(request, book_id):
    if request.method == "OPTIONS":
        return options_response()

    if request.method not in {"GET", "PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)

    parsed_id, error = parse_book_id(book_id)
    if error:
        return json_response({"error": error}, status=400)

    if request.method == "GET":
        book = Book.objects.prefetch_related("captures").filter(id=parsed_id).first()
        if book is None:
            return json_response({"error": "Book not found."}, status=404)
        return json_response({"book": serialize_book(book, request)})

    if request.method == "PATCH":
        data, err_resp = json_body_or_error(request)
        if err_resp:
            return err_resp
        with transaction.atomic():
            book = Book.objects.select_for_update().filter(id=parsed_id).first()
            if book is None:
                return json_response({"error": "Book not found."}, status=404)
            updated_fields = {"updated_at"}
            if "title" in data:
                title = clean_text(data["title"], 160)
                if not title:
                    return json_response({"error": "Title cannot be blank."}, status=400)
                book.title = title
                updated_fields.add("title")
            if "author" in data:
                book.author = clean_text(data["author"], 120)
                updated_fields.add("author")
            if "color" in data:
                color = clean_text(data["color"], 40)
                if color in SOURCE_COLORS:
                    book.color = color
                    updated_fields.add("color")
            for json_key, model_field, limit in BIBLIO_FIELDS:
                if json_key in data:
                    setattr(book, model_field, clean_text(data[json_key], limit))
                    updated_fields.add(model_field)
            if "currentPage" in data:
                previous_page = book.current_page or 1
                current_page, page_err = parse_positive_int(data["currentPage"], "currentPage")
                if page_err:
                    return json_response({"error": page_err}, status=400)
                book.current_page = min(current_page, book.total_pages)
                book.last_read_at = timezone.now()
                add_reading_date(book, book.last_read_at)
                updated_fields.update({"current_page", "last_read_at", "reading_dates"})
                if book.current_page > previous_page:
                    activity_error = merge_reading_activity(book, {
                        "date": local_date_string(book.last_read_at),
                        "pagesRead": book.current_page - previous_page,
                    })
                    if activity_error:
                        return json_response({"error": activity_error}, status=400)
                    updated_fields.add("reading_activity")
            if "cover" in data:
                book.cover = clean_text(data["cover"], 12) or "PDF"
                updated_fields.add("cover")
            book.save(update_fields=sorted(updated_fields))
            return json_response({"book": serialize_book(book, request)})

    with transaction.atomic():
        book = Book.objects.select_for_update().filter(id=parsed_id).first()
        if book is None:
            return json_response({"error": "Book not found."}, status=404)
        pdf_path = book.pdf.path if book.pdf and book.pdf.name else None
        book.delete()
        if pdf_path:
            transaction.on_commit(lambda p=pdf_path: safe_remove_media_file(p))
        return json_response({"deleted": True})


@csrf_exempt
def book_reattach_pdf(request, book_id):
    """Re-attach a PDF file to a book restored from metadata-only backup."""
    if request.method == "OPTIONS":
        return options_response()
    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)

    parsed_id, error = parse_book_id(book_id)
    if error:
        return json_response({"error": error}, status=400)

    uploaded_pdf = request.FILES.get("pdf")
    safe_name, pdf_error = validate_uploaded_pdf(uploaded_pdf)
    if pdf_error:
        return pdf_error

    total_pages, page_err = parse_positive_int(request.POST.get("totalPages"), "totalPages", default=None)
    if page_err:
        return json_response({"error": page_err}, status=400)

    cover_image, cover_error = validate_cover_image(request.POST.get("coverImage", ""))
    if cover_error:
        return json_response({"error": cover_error}, status=400)

    with transaction.atomic():
        book = Book.objects.select_for_update().filter(id=parsed_id).first()
        if book is None:
            return json_response({"error": "Book not found."}, status=404)
        old_pdf_path = book.pdf.path if book.pdf and book.pdf.name else None
        book.pdf = uploaded_pdf
        book.file_name = safe_name
        book.file_size = uploaded_pdf.size
        book.file_type = uploaded_pdf.content_type or "application/pdf"
        updated_fields = ["pdf", "file_name", "file_size", "file_type", "updated_at"]
        if total_pages is not None:
            book.total_pages = total_pages
            book.current_page = min(book.current_page, total_pages)
            updated_fields.extend(["total_pages", "current_page"])
        if cover_image:
            book.cover_image = cover_image
            updated_fields.append("cover_image")
        book.save(update_fields=updated_fields)
        if old_pdf_path:
            transaction.on_commit(lambda p=old_pdf_path: safe_remove_media_file(p))
        return json_response({"book": serialize_book(book, request)})


@csrf_exempt
def book_captures(request, book_id):
    if request.method == "OPTIONS":
        return options_response()

    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)

    parsed_id, error = parse_book_id(book_id)
    if error:
        return json_response({"error": error}, status=400)

    data, err_resp = json_body_or_error(request)
    if err_resp:
        return err_resp

    capture_type = data.get("type")
    if capture_type not in CAPTURE_FIELDS:
        return json_response({"error": "Invalid capture type."}, status=400)

    allowed_fields = CAPTURE_FIELDS[capture_type]
    capture = {}
    for key in allowed_fields:
        if key not in data:
            continue
        if key == "tags":
            tags = data.get("tags")
            if isinstance(tags, str):
                tags = tags.split(",")
            if not isinstance(tags, list):
                tags = []
            capture["tags"] = [clean_text(tag, 32) for tag in tags if clean_text(tag, 32)][:8]
        elif key == "anchor":
            anchor_val, anchor_err = validate_anchor(data.get("anchor"))
            if anchor_err:
                return json_response({"error": anchor_err}, status=400)
            capture["anchor"] = anchor_val
        else:
            capture[key] = clean_text(data.get(key, ""))
    if any(len(capture.get(field) or "") > MAX_QUOTE_CHARS for field in ("quote", "note")):
        return json_response({"error": QUOTE_TOO_LONG}, status=400)
    required_field = CAPTURE_REQUIRED_FIELDS[capture_type]
    if not capture.get(required_field):
        return json_response({"error": f"{required_field} is required."}, status=400)

    with transaction.atomic():
        book = Book.objects.select_for_update().filter(id=parsed_id).first()
        if book is None:
            return json_response({"error": "Book not found."}, status=404)

        page, page_err = parse_positive_int(capture.get("page") or book.current_page, "page")
        if page_err:
            return json_response({"error": page_err}, status=400)
        now = timezone.now().isoformat()
        clamped_page = min(page, book.total_pages)

        if capture_type == "notes":
            ensure_legacy_notes_synced_to_captures(book)
            first_row = Capture.objects.filter(book=book).order_by("position").first()
            next_pos = (first_row.position - 1) if first_row else 0
            cap_obj = Capture.objects.create(
                id=str(uuid.uuid4()),
                book=book,
                quote=capture["quote"],
                note=capture.get("note", ""),
                tags=capture.get("tags", []),
                page=clamped_page,
                status="new",
                review_count=0,
                last_reviewed_at="",
                mastered_at="",
                anchor=capture.get("anchor"),
                position=next_pos,
                created_at=now,
                updated_at="",
            )
            activity_error = merge_reading_activity(book, {
                "date": local_date_string(timezone.now()),
                "quotesSaved": 1,
            })
            if activity_error:
                return json_response({"error": activity_error}, status=400)
            book.save(update_fields=["reading_activity", "updated_at"])
            sync_book_notes_from_captures(book)
            return json_response({"capture": cap_obj.to_dict(), "book": serialize_book(book, request)}, status=201)

        capture["id"] = str(uuid.uuid4())
        capture["page"] = clamped_page
        capture["createdAt"] = now
        captures = list(getattr(book, capture_type) or [])
        captures.insert(0, capture)
        setattr(book, capture_type, captures)
        book.save(update_fields=[capture_type, "updated_at"])
        return json_response({"capture": capture, "book": serialize_book(book, request)}, status=201)


@csrf_exempt
def book_activity(request, book_id):
    if request.method == "OPTIONS":
        return options_response()

    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)

    parsed_id, error = parse_book_id(book_id)
    if error:
        return json_response({"error": error}, status=400)

    data, err_resp = json_body_or_error(request)
    if err_resp:
        return err_resp

    with transaction.atomic():
        book = Book.objects.select_for_update().filter(id=parsed_id).first()
        if book is None:
            return json_response({"error": "Book not found."}, status=404)

        activity_error = merge_reading_activity(book, data)
        if activity_error:
            return json_response({"error": activity_error}, status=400)
        book.last_read_at = timezone.now()
        add_reading_date(book, book.last_read_at)
        book.save(update_fields=["reading_activity", "last_read_at", "reading_dates", "updated_at"])
        return json_response({"book": serialize_book(book, request)})


@csrf_exempt
def book_capture_detail(request, book_id, capture_id):
    if request.method == "OPTIONS":
        return options_response()

    if request.method not in {"PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)

    parsed_id, error = parse_book_id(book_id)
    if error:
        return json_response({"error": error}, status=400)

    if request.method == "PATCH":
        data, err_resp = json_body_or_error(request)
        if err_resp:
            return err_resp

        status = clean_text(data.get("status", ""), 24)
        if "status" in data and status not in QUOTE_REVIEW_STATUSES:
            return json_response({"error": "status must be new, learning, or mastered."}, status=400)
        changes = {}
        for field in ("quote", "note"):
            if field in data:
                changes[field] = clean_text(data[field])
        if "quote" in changes and not changes["quote"]:
            return json_response({"error": "quote is required."}, status=400)
        if any(len(value) > MAX_QUOTE_CHARS for value in changes.values()):
            return json_response({"error": QUOTE_TOO_LONG}, status=400)
        if "page" in data:
            if type(data["page"]) is not int or data["page"] < 1:
                return json_response({"error": "page must be a positive integer."}, status=400)
        if "tags" in data:
            tags = data["tags"].split(",") if isinstance(data["tags"], str) else data["tags"]
            if not isinstance(tags, list):
                return json_response({"error": "tags must be a list."}, status=400)
            changes["tags"] = list(dict.fromkeys(clean_text(tag, 32) for tag in tags if clean_text(tag)))[:8]
        if "anchor" in data:
            anchor_val, anchor_err = validate_anchor(data.get("anchor"))
            if anchor_err:
                return json_response({"error": anchor_err}, status=400)
            changes["anchor"] = anchor_val

        with transaction.atomic():
            book = Book.objects.select_for_update().filter(id=parsed_id).first()
            if book is None:
                return json_response({"error": "Book not found."}, status=404)
            ensure_legacy_notes_synced_to_captures(book)
            cap = Capture.objects.select_for_update().filter(book=book, id=str(capture_id)).first()
            if cap is None:
                return json_response({"error": "Quote not found."}, status=404)

            now = timezone.now().isoformat()
            if "quote" in changes:
                cap.quote = changes["quote"]
            if "note" in changes:
                cap.note = changes["note"]
            if "tags" in changes:
                cap.tags = changes["tags"]
            if "page" in data:
                cap.page = min(data["page"], book.total_pages)
            if "anchor" in changes:
                cap.anchor = changes["anchor"]
            if "status" in data:
                cap.status = status
                cap.review_count = parse_review_count(cap.review_count) + 1
                cap.last_reviewed_at = now
                cap.mastered_at = now if status == "mastered" else ""
            cap.updated_at = now
            cap.save()
            sync_book_notes_from_captures(book)
            return json_response({"capture": cap.to_dict(), "book": serialize_book(book, request)})

    with transaction.atomic():
        book = Book.objects.select_for_update().filter(id=parsed_id).first()
        if book is None:
            return json_response({"error": "Book not found."}, status=404)
        ensure_legacy_notes_synced_to_captures(book)
        deleted_count, _ = Capture.objects.filter(book=book, id=str(capture_id)).delete()
        if not deleted_count:
            return json_response({"error": "Quote not found."}, status=404)
        sync_book_notes_from_captures(book)
        return json_response({"deleted": True, "book": serialize_book(book, request)})
