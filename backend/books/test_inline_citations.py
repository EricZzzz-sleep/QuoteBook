from django.test import TestCase

from .citations import build_citation_index


class InlineCitationApiTests(TestCase):
    def make_item(self, **overrides):
        base = {
            "key": "pdf:book-1:quote-1",
            "quoteId": "quote-1",
            "bookId": "book-1",
            "kind": "pdf",
            "quote": "Memory is a conversation.",
            "note": "Margin note",
            "sourceTitle": "On Memory",
            "author": "A. Author",
            "page": 42,
            "color": "cover-teal",
            "year": "2020",
            "missing": False,
        }
        base.update(overrides)
        return base

    def test_valid_inline_citation_in_paragraph_and_heading_requires_schema_v2(self):
        doc_content = {
            "type": "doc",
            "content": [
                {
                    "type": "heading",
                    "attrs": {"level": 2},
                    "content": [
                        {"type": "text", "text": "Heading "},
                        {"type": "inlineCitation", "attrs": {"items": [self.make_item()]}},
                    ],
                },
                {
                    "type": "paragraph",
                    "content": [
                        {"type": "text", "text": "Both authors agree "},
                        {
                            "type": "inlineCitation",
                            "attrs": {
                                "items": [
                                    self.make_item(key="pdf:b1:q1", author="Ishiguro", page=42),
                                    self.make_item(key="manual:m1", kind="manual", bookId="", author="Arendt", page=118),
                                ]
                            },
                        },
                    ],
                },
            ],
        }

        # schemaVersion 1 must be rejected when inlineCitation is present
        bad_ver = self.client.post(
            "/api/documents/",
            {"title": "Wrong Version", "schemaVersion": 1, "content": doc_content},
            content_type="application/json",
        )
        self.assertEqual(bad_ver.status_code, 400)

        # schemaVersion 2 succeeds
        ok = self.client.post(
            "/api/documents/",
            {"title": "Synthesis Draft", "schemaVersion": 2, "content": doc_content},
            content_type="application/json",
        )
        self.assertEqual(ok.status_code, 201)
        self.assertEqual(ok.json()["document"]["schemaVersion"], 2)

    def test_invalid_inline_citations_are_rejected(self):
        invalid_docs = [
            # Block-level inlineCitation (must be inside paragraph/heading)
            {"type": "doc", "content": [{"type": "inlineCitation", "attrs": {"items": [self.make_item()]}}]},
            # Empty items
            {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "inlineCitation", "attrs": {"items": []}}]}]},
            # More than 8 items
            {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "inlineCitation", "attrs": {"items": [self.make_item(key=f"manual:{i}") for i in range(9)]}}]}]},
            # Unknown field in item
            {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "inlineCitation", "attrs": {"items": [self.make_item(evil="xss")]}}]}]},
            # Invalid page
            {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "inlineCitation", "attrs": {"items": [self.make_item(page=0)]}}]}]},
            # Overly long quote text
            {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "inlineCitation", "attrs": {"items": [self.make_item(quote="x" * 50_001)]}}]}]},
        ]
        for content in invalid_docs:
            resp = self.client.post(
                "/api/documents/",
                {"title": "Bad", "schemaVersion": 2, "content": content},
                content_type="application/json",
            )
            self.assertEqual(resp.status_code, 400, f"Expected 400 for {content}")

        # schemaVersion 3 rejected
        v3 = self.client.post("/api/documents/", {"title": "V3", "schemaVersion": 3}, content_type="application/json")
        self.assertEqual(v3.status_code, 400)

    def test_build_citation_index_counts_block_and_inline_references(self):
        docs = [
            {
                "id": "doc-1",
                "title": "Essay One",
                "content": {
                    "type": "doc",
                    "content": [
                        {"type": "sourcedQuote", "attrs": {"key": "pdf:b1:q1", "quote": "Q1"}},
                        {
                            "type": "paragraph",
                            "content": [
                                {
                                    "type": "inlineCitation",
                                    "attrs": {"items": [self.make_item(key="pdf:b1:q1"), self.make_item(key="manual:m2")]},
                                }
                            ],
                        },
                    ],
                },
            },
            {
                "id": "doc-2",
                "title": "Essay Two",
                "content": {
                    "type": "doc",
                    "content": [
                        {
                            "type": "paragraph",
                            "content": [
                                {"type": "inlineCitation", "attrs": {"items": [self.make_item(key="manual:m2")]}}
                            ],
                        }
                    ],
                },
            },
        ]

        idx = build_citation_index(docs)
        self.assertEqual(
            idx["pdf:b1:q1"],
            [
                {"documentId": "doc-1", "title": "Essay One", "type": "block"},
                {"documentId": "doc-1", "title": "Essay One", "type": "inline"},
            ],
        )
        self.assertEqual(
            idx["manual:m2"],
            [
                {"documentId": "doc-1", "title": "Essay One", "type": "inline"},
                {"documentId": "doc-2", "title": "Essay Two", "type": "inline"},
            ],
        )
