"""Pure-function citation inspection and bidirectional backlink index."""

from __future__ import annotations


def content_has_inline_citation(node) -> bool:
    if not isinstance(node, dict):
        return False
    if node.get("type") == "inlineCitation":
        return True
    children = node.get("content")
    if isinstance(children, list):
        return any(content_has_inline_citation(child) for child in children)
    return False


def build_citation_index(documents: list[dict]) -> dict[str, list[dict]]:
    """Compute quoteKey -> [{documentId, title, type}] across block and inline citations."""
    index: dict[str, list[dict]] = {}

    for doc in documents or []:
        if not isinstance(doc, dict):
            continue
        doc_id = str(doc.get("id") or "")
        title = str(doc.get("title") or "Untitled document")
        content = doc.get("content")
        if not doc_id or not isinstance(content, dict):
            continue

        seen_pairs: set[tuple[str, str]] = set()

        def walk(node):
            if not isinstance(node, dict):
                return
            kind = node.get("type")
            attrs = node.get("attrs") if isinstance(node.get("attrs"), dict) else {}
            if kind == "sourcedQuote":
                key = str(attrs.get("key") or "")
                if key:
                    seen_pairs.add((key, "block"))
            elif kind == "inlineCitation":
                items = attrs.get("items")
                if isinstance(items, list):
                    for item in items:
                        if isinstance(item, dict):
                            key = str(item.get("key") or "")
                            if key:
                                seen_pairs.add((key, "inline"))
            children = node.get("content")
            if isinstance(children, list):
                for child in children:
                    walk(child)

        walk(content)
        for key, ref_type in sorted(seen_pairs):
            index.setdefault(key, []).append({
                "documentId": doc_id,
                "title": title,
                "type": ref_type,
            })

    return index
