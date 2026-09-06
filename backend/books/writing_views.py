"""Writing documents and manually entered sources; PDF captures keep their IDs."""
import json
import uuid
from urllib.parse import urlsplit

from django.db import transaction
from django.views.decorators.csrf import csrf_exempt

from .models import ManualQuote, WritingDocument
from .views import clean_text, json_response, options_response, parse_json_body


NODE_TYPES = {"doc", "paragraph", "heading", "text", "bulletList", "orderedList", "listItem", "blockquote", "hardBreak", "sourcedQuote"}
MARK_TYPES = {"bold", "italic", "link"}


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
            return all(child in {"text", "hardBreak"} for child in child_types)
        return not children

    try:
        return visit(value)
    except (ValueError, TypeError, RecursionError):
        return False


def serialize_document(document):
    return {"id": str(document.id), "title": document.title, "content": document.content,
            "schemaVersion": document.schema_version, "revision": document.revision,
            "createdAt": document.created_at.isoformat(), "updatedAt": document.updated_at.isoformat()}


def serialize_manual(quote):
    return {"id": str(quote.id), "quote": quote.quote, "note": quote.note, "tags": quote.tags,
            "sourceTitle": quote.source_title, "author": quote.author, "page": quote.page,
            "createdAt": quote.created_at.isoformat(), "updatedAt": quote.updated_at.isoformat()}


def body(request):
    data, error = parse_json_body(request)
    if error or not isinstance(data, dict):
        return None, json_response({"error": error or "Request body must be a JSON object."}, status=400)
    return data, None


def record_id(value):
    try:
        return uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        return None


def document_fields(data):
    fields = {}
    if "title" in data:
        fields["title"] = clean_text(data["title"], 160) or "Untitled document"
    if "schemaVersion" in data and (type(data["schemaVersion"]) is not int or data["schemaVersion"] != 1):
        return None, "Unsupported document format."
    if "content" in data:
        if not valid_content(data["content"]):
            return None, "Invalid document content."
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
        fields, error = document_fields(data)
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
        return json_response({"quotes": [serialize_manual(q) for q in ManualQuote.objects.all()]})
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
    quote, created = ManualQuote.objects.get_or_create(id=identity, defaults=fields)
    return json_response({"quote": serialize_manual(quote)}, status=201 if created else 200)


@csrf_exempt
def manual_quote_detail(request, quote_id):
    if request.method == "OPTIONS":
        return options_response()
    if request.method not in {"GET", "PATCH", "DELETE"}:
        return json_response({"error": "Method not allowed."}, status=405)
    identity = record_id(quote_id)
    quote = ManualQuote.objects.filter(id=identity).first() if identity else None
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
    quote.save()
    return json_response({"quote": serialize_manual(quote)})
