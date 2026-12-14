"""Writing documents, manual quotes, and normalized bibliographic Sources."""
import json
import uuid
from urllib.parse import urlsplit

from django.db import transaction
from django.views.decorators.csrf import csrf_exempt

from .citations import content_has_inline_citation
from .models import Book, ManualQuote, SOURCE_COLORS, Source, WritingDocument
from .views import BIBLIO_FIELDS, MAX_QUOTE_CHARS, QUOTE_TOO_LONG, clean_text, json_body_or_error, json_response, options_response


NODE_TYPES = {"doc", "paragraph", "heading", "text", "bulletList", "orderedList", "listItem", "blockquote", "hardBreak", "sourcedQuote", "inlineCitation"}
MARK_TYPES = {"bold", "italic", "link"}
INLINE_ITEM_LIMITS = {
    "key": 200,
    "quoteId": 80,
    "bookId": 80,
    "kind": 16,
    "quote": MAX_QUOTE_CHARS,
    "note": MAX_QUOTE_CHARS,
    "sourceTitle": 160,
    "author": 120,
    "color": 40,
    "year": 16,
}



def next_source_color() -> str:
    """Least-used colour across books and sources, so a new source stands apart in
    the matrix, highlights and citation pills instead of repeating the first book's colour."""
    from collections import Counter

    used = Counter(Book.objects.values_list("color", flat=True))
    used.update(Source.objects.values_list("color", flat=True))
    return min(SOURCE_COLORS, key=lambda color: (used[color], SOURCE_COLORS.index(color)))

def valid_inline_citation_item(item):
    if not isinstance(item, dict):
        return False
    allowed = set(INLINE_ITEM_LIMITS) | {"page", "missing"}
    if not set(item.keys()).issubset(allowed):
        return False
    if not isinstance(item.get("key"), str) or not item["key"].strip():
        return False
    for field, max_len in INLINE_ITEM_LIMITS.items():
        if field in item:
            val = item[field]
            if not isinstance(val, str) or len(val) > max_len:
                return False
    page = item.get("page")
    if page is not None and (type(page) is not int or page < 1):
        return False
    if "missing" in item and type(item["missing"]) is not bool:
        return False
    return True


def valid_content(value):
    if not isinstance(value, dict) or value.get("type") != "doc":
        return False
    if len(json.dumps(value)) > 2_000_000:
        return False

    def visit(node, depth=0):
        if depth > 40 or not isinstance(node, dict) or node.get("type") not in NODE_TYPES:
            return False
        attrs = node.get("attrs", {})
        if not isinstance(attrs, dict):
            return False
        if node["type"] == "text" and (not isinstance(node.get("text"), str) or not node["text"]):
            return False
        if node["type"] == "heading" and attrs.get("level") not in (2, 3):
            return False
        if node["type"] == "sourcedQuote":
            if any(not isinstance(attrs.get(k, ""), str) for k in ("key", "quote", "sourceTitle", "author", "bookId", "quoteId", "note")):
                return False
            page = attrs.get("page")
            if page is not None and (type(page) is not int or page < 1):
                return False
        if node["type"] == "inlineCitation":
            items = attrs.get("items")
            if not isinstance(items, list) or not (1 <= len(items) <= 8):
                return False
            if not all(valid_inline_citation_item(item) for item in items):
                return False
        marks = node.get("marks", [])
        if not isinstance(marks, list):
            return False
        for mark in marks:
            if not isinstance(mark, dict) or mark.get("type") not in MARK_TYPES:
                return False
            if mark["type"] == "link":
                mark_attrs = mark.get("attrs", {})
                if not isinstance(mark_attrs, dict):
                    return False
                href = mark_attrs.get("href", "")
                if not isinstance(href, str) or urlsplit(href).scheme.lower() not in {"https", "http", "mailto"}:
                    return False
        children = node.get("content", [])
        if not isinstance(children, list) or not all(visit(child, depth + 1) for child in children):
            return False
        kind = node["type"]
        child_types = [child["type"] for child in children]
        blocks = {"paragraph", "heading", "bulletList", "orderedList", "blockquote", "sourcedQuote"}
        if kind in {"doc", "blockquote"}:
            return bool(children) and all(child in blocks for child in child_types)
        if kind == "listItem":
            return bool(children) and child_types[0] == "paragraph" and all(child in blocks for child in child_types)
        if kind in {"bulletList", "orderedList"}:
            return bool(children) and all(child == "listItem" for child in child_types)
        if kind in {"paragraph", "heading"}:
            return all(child in {"text", "hardBreak", "inlineCitation"} for child in child_types)
        return not children

    try:
        return visit(value)
    except (ValueError, TypeError, RecursionError):
        return False


def serialize_document(document):
    return {"id": str(document.id), "title": document.title, "content": document.content,
            "schemaVersion": document.schema_version, "revision": document.revision,
            "createdAt": document.created_at.isoformat(), "updatedAt": document.updated_at.isoformat()}


def serialize_source(source):
    data = {
        "id": str(source.id),
        "title": source.title,
        "author": source.author,
        "color": source.color or "cover-teal",
        "createdAt": source.created_at.isoformat(),
        "updatedAt": source.updated_at.isoformat(),
    }
    for json_key, model_field, _ in BIBLIO_FIELDS:
        data[json_key] = getattr(source, model_field, "") or ""
    return data


def serialize_manual(quote):
    source = quote.source
    return {
        "id": str(quote.id),
        "sourceId": str(source.id) if source else "",
        "quote": quote.quote,
        "note": quote.note,
        "tags": quote.tags,
        "sourceTitle": source.title if source else quote.source_title,
        "author": source.author if source else quote.author,
        "color": (source.color if source else "") or "cover-teal",
        "year": (source.year if source else "") or "",
        "page": quote.page,
        "createdAt": quote.created_at.isoformat(),
        "updatedAt": quote.updated_at.isoformat(),
    }


def resolve_or_create_source(source_title: str, author: str = "", extra_biblio: dict | None = None) -> Source | None:
    title = clean_text(source_title, 160)
    if not title:
        return None
    author_clean = clean_text(author, 120)
    existing = Source.objects.filter(title=title, author=author_clean).first()
    if existing:
        if extra_biblio:
            changed = []
            for field, val in extra_biblio.items():
                if val and not getattr(existing, field, ""):
                    setattr(existing, field, val)
                    changed.append(field)
            if changed:
                existing.save(update_fields=[*changed, "updated_at"])
        return existing
    color = next_source_color()
    return Source.objects.create(title=title, author=author_clean, color=color, **(extra_biblio or {}))


def body(request):
    return json_body_or_error(request)


def record_id(value):
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return None


def document_fields(data, existing_schema_version=1):
    fields = {}
    if "title" in data:
        fields["title"] = clean_text(data["title"], 160) or "Untitled document"
    requested_version = data.get("schemaVersion")
    if "schemaVersion" in data:
        if type(requested_version) is not int or requested_version not in (1, 2):
            return None, "Unsupported document format."
        fields["schema_version"] = requested_version
    if "content" in data:
        if not valid_content(data["content"]):
            return None, "Invalid document content."
        has_inline = content_has_inline_citation(data["content"])
        effective_version = fields.get("schema_version", existing_schema_version)
        if has_inline and effective_version != 2:
            return None, "Documents with inline citations must use schemaVersion 2."
        fields["content"] = data["content"]
    return fields, None


@csrf_exempt
def documents(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method == "GET":
        return json_response({"documents": [serialize_document(d) for d in WritingDocument.objects.all()]})
    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)
    data, error = body(request)
    if error is not None:
        return error
    fields, error = document_fields(data)
    if error:
        return json_response({"error": error}, status=400)
    identity = record_id(data.get("id", uuid.uuid4()))
    if identity is None:
        return json_response({"error": "Invalid document ID."}, status=400)
    fields.setdefault("content", {"type": "doc", "content": [{"type": "paragraph"}]})
    with transaction.atomic():
        document, created = WritingDocument.objects.get_or_create(id=identity, defaults=fields)
    # A retried creation must not overwrite an existing document.
    return json_response({"document": serialize_document(document)}, status=201 if created else 200)


@csrf_exempt
def document_detail(request, document_id):
    if request.method == "OPTIONS":
        return options_response()
    if request.method not in {"GET", "PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)
    identity = record_id(document_id)
    if identity is None:
        return json_response({"error": "Invalid document ID."}, status=400)
    with transaction.atomic():
        document = WritingDocument.objects.select_for_update().filter(id=identity).first()
        if document is None:
            return json_response({"error": "Document not found."}, status=404)
        if request.method == "DELETE":
            document.delete()
            return json_response({"deleted": True})
        if request.method == "GET":
            return json_response({"document": serialize_document(document)})
        data, error = body(request)
        if error is not None:
            return error
        if type(data.get("revision")) is not int or data["revision"] != document.revision:
            return json_response({"error": "This document changed elsewhere. Your local draft has been kept.",
                                  "document": serialize_document(document)}, status=409)
        fields, error = document_fields(data, existing_schema_version=document.schema_version)
        if error:
            return json_response({"error": error}, status=400)
        for key, value in fields.items():
            setattr(document, key, value)
        document.revision += 1
        document.save()
        return json_response({"document": serialize_document(document)})


def manual_fields(data):
    fields = {}
    for key, target, limit in [("quote", "quote", None), ("note", "note", None),
                                ("sourceTitle", "source_title", 160), ("author", "author", 120)]:
        if key in data:
            fields[target] = clean_text(data[key], limit)
    if "quote" in fields and not fields["quote"]:
        return None, "Quote text is required."
    if any(len(fields.get(key) or "") > MAX_QUOTE_CHARS for key in ("quote", "note")):
        return None, QUOTE_TOO_LONG
    if "tags" in data:
        tags = data["tags"].split(",") if isinstance(data["tags"], str) else data["tags"]
        if not isinstance(tags, list):
            return None, "Keywords must be a list."
        fields["tags"] = list(dict.fromkeys(clean_text(tag, 32) for tag in tags if clean_text(tag)))[:8]
    if "page" in data:
        page = data["page"]
        if page in (None, ""):
            fields["page"] = None
        elif type(page) is not int or page < 1:
            return None, "Page must be a positive whole number."
        else:
            fields["page"] = page
    return fields, None


@csrf_exempt
def manual_quotes(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method == "GET":
        return json_response({"quotes": [serialize_manual(q) for q in ManualQuote.objects.select_related("source").all()]})
    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)
    data, error = body(request)
    if error is not None:
        return error
    fields, error = manual_fields(data)
    if error or not fields.get("quote"):
        return json_response({"error": error or "Quote text is required."}, status=400)
    identity = record_id(data.get("id", uuid.uuid4()))
    if identity is None:
        return json_response({"error": "Invalid quote ID."}, status=400)
    extra_biblio = {model_field: clean_text(data.get(json_key), limit) for json_key, model_field, limit in BIBLIO_FIELDS if json_key in data}
    source = resolve_or_create_source(fields.get("source_title", ""), fields.get("author", ""), extra_biblio)
    if source:
        fields["source"] = source
    quote, created = ManualQuote.objects.get_or_create(id=identity, defaults=fields)
    return json_response({"quote": serialize_manual(quote)}, status=201 if created else 200)


@csrf_exempt
def manual_quote_detail(request, quote_id):
    if request.method == "OPTIONS":
        return options_response()
    if request.method not in {"GET", "PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)
    identity = record_id(quote_id)
    quote = ManualQuote.objects.select_related("source").filter(id=identity).first() if identity else None
    if quote is None:
        return json_response({"error": "Quote not found."}, status=404)
    if request.method == "GET":
        return json_response({"quote": serialize_manual(quote)})
    if request.method == "DELETE":
        quote.delete()
        return json_response({"deleted": True})
    data, error = body(request)
    if error is not None:
        return error
    fields, error = manual_fields(data)
    if error:
        return json_response({"error": error}, status=400)
    for key, value in fields.items():
        setattr(quote, key, value)
    if "source_title" in fields or "author" in fields:
        extra_biblio = {model_field: clean_text(data.get(json_key), limit) for json_key, model_field, limit in BIBLIO_FIELDS if json_key in data}
        quote.source = resolve_or_create_source(quote.source_title, quote.author, extra_biblio)
    quote.save()
    return json_response({"quote": serialize_manual(quote)})


@csrf_exempt
def sources_collection(request):
    if request.method == "OPTIONS":
        return options_response()
    if request.method == "GET":
        return json_response({"sources": [serialize_source(s) for s in Source.objects.all()]})
    if request.method != "POST":
        return json_response({"error": "Method not allowed."}, status=405)
    data, error = body(request)
    if error is not None:
        return error
    title = clean_text(data.get("title"), 160)
    if not title:
        return json_response({"error": "Source title is required."}, status=400)
    author = clean_text(data.get("author"), 120)
    color = clean_text(data.get("color"), 40)
    if color not in SOURCE_COLORS:
        color = next_source_color()
    extra = {model_field: clean_text(data.get(json_key), limit) for json_key, model_field, limit in BIBLIO_FIELDS if json_key in data}
    source, created = Source.objects.get_or_create(title=title, author=author, defaults={"color": color, **extra})
    if not created and extra:
        for k, v in extra.items():
            setattr(source, k, v)
        source.save()
    return json_response({"source": serialize_source(source)}, status=201 if created else 200)


@csrf_exempt
def source_detail(request, source_id):
    if request.method == "OPTIONS":
        return options_response()
    if request.method not in {"GET", "PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)
    identity = record_id(source_id)
    source = Source.objects.filter(id=identity).first() if identity else None
    if source is None:
        return json_response({"error": "Source not found."}, status=404)
    if request.method == "GET":
        return json_response({"source": serialize_source(source)})
    if request.method == "DELETE":
        source.delete()
        return json_response({"deleted": True})
    data, error = body(request)
    if error is not None:
        return error
    if "title" in data:
        title = clean_text(data["title"], 160)
        if not title:
            return json_response({"error": "Source title cannot be blank."}, status=400)
        source.title = title
    if "author" in data:
        source.author = clean_text(data["author"], 120)
    if "color" in data and data["color"] in SOURCE_COLORS:
        source.color = data["color"]
    for json_key, model_field, limit in BIBLIO_FIELDS:
        if json_key in data:
            setattr(source, model_field, clean_text(data[json_key], limit))
    source.save()
    # Keep denormalized ManualQuote title/author in sync when a Source is renamed
    source.quotes.update(source_title=source.title, author=source.author)
    return json_response({"source": serialize_source(source)})
