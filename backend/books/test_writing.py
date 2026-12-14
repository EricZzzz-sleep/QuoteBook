import uuid
from django.test import TestCase
from .models import Book, WritingDocument


class WritingApiTests(TestCase):
    def create_document(self, **extra):
        value = {"id": str(uuid.uuid4()), "title": "Across texts", "schemaVersion": 1,
                 "content": {"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "An original thought."}]}]}}
        value.update(extra)
        response = self.client.post('/api/documents/', value, content_type='application/json')
        self.assertEqual(response.status_code, 201, response.content)
        return response.json()['document']

    def test_document_round_trip_without_books(self):
        document = self.create_document()
        self.assertFalse(Book.objects.exists())
        self.assertEqual(self.client.get('/api/documents/').json()['documents'][0]['content'], document['content'])
        self.assertEqual(self.client.get(f'/api/documents/{document["id"]}/').json()['document'], document)

    def test_update_requires_current_revision(self):
        document = self.create_document()
        url = f'/api/documents/{document["id"]}/'
        changed = self.client.patch(url, {"title": "Revised", "revision": 1}, content_type='application/json')
        self.assertEqual(changed.status_code, 200)
        self.assertEqual(changed.json()['document']['revision'], 2)
        stale = self.client.patch(url, {"title": "Old edit", "revision": 1}, content_type='application/json')
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(self.client.get(url).json()['document']['title'], 'Revised')

    def test_retried_create_does_not_overwrite(self):
        document = self.create_document()
        response = self.client.post('/api/documents/', {**document, 'title': 'Retried old title'}, content_type='application/json')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['document']['title'], 'Across texts')
        self.assertEqual(WritingDocument.objects.count(), 1)

    def test_document_delete_does_not_delete_quotes(self):
        quote = self.client.post('/api/manual-quotes/', {"quote": "A kept passage."}, content_type='application/json').json()['quote']
        document = self.create_document()
        self.assertEqual(self.client.delete(f'/api/documents/{document["id"]}/').status_code, 200)
        self.assertEqual(self.client.get(f'/api/manual-quotes/{quote["id"]}/').status_code, 200)

    def test_invalid_document_formats_and_unsafe_links_are_rejected(self):
        for value in [None, [], {"type": "script"}, {"type": "doc", "content": [{"type": "text", "text": "click", "marks": [{"type": "link", "attrs": {"href": "javascript:alert(1)"}}]}]}]:
            response = self.client.post('/api/documents/', {"content": value}, content_type='application/json')
            self.assertEqual(response.status_code, 400)
        self.assertEqual(self.client.post('/api/documents/', {"schemaVersion": 3}, content_type='application/json').status_code, 400)
        self.assertFalse(WritingDocument.objects.exists())

    def test_bad_body_and_ids_return_validation_errors(self):
        for endpoint in ['/api/documents/', '/api/manual-quotes/']:
            self.assertEqual(self.client.post(endpoint, '[]', content_type='application/json').status_code, 400)
            self.assertEqual(self.client.post(endpoint, '{bad', content_type='application/json').status_code, 400)
            self.assertEqual(self.client.put(endpoint, '{}', content_type='application/json').status_code, 405)
            self.assertEqual(self.client.options(endpoint).status_code, 200)
        self.assertEqual(self.client.get('/api/documents/not-a-uuid/').status_code, 400)
        self.assertEqual(self.client.get(f'/api/documents/{uuid.uuid4()}/').status_code, 404)

    def test_invalid_editor_nesting_is_rejected_before_it_can_break_reopening(self):
        for children in [[], [{"type": "text", "text": "Unwrapped"}],
                         [{"type": "bulletList", "content": [{"type": "paragraph"}]}],
                         [{"type": "paragraph", "content": [{"type": "sourcedQuote"}]}]]:
            response = self.client.post('/api/documents/', {"content": {"type": "doc", "content": children}}, content_type='application/json')
            self.assertEqual(response.status_code, 400)

    def test_manual_quote_create_edit_and_delete(self):
        result = self.client.post('/api/manual-quotes/', {"quote": "A passage", "note": "My thought", "sourceTitle": "Book A", "tags": ["memory", "memory"]}, content_type='application/json')
        self.assertEqual(result.status_code, 201)
        quote = result.json()['quote']
        self.assertIsNone(quote['page'])
        self.assertEqual(quote['tags'], ['memory'])
        url = f'/api/manual-quotes/{quote["id"]}/'
        result = self.client.patch(url, {"quote": "Corrected passage", "note": "Revised thought", "author": "A. Writer", "page": 7}, content_type='application/json')
        self.assertEqual(result.status_code, 200)
        self.assertEqual(result.json()['quote']['quote'], 'Corrected passage')
        self.assertEqual(result.json()['quote']['sourceTitle'], 'Book A')
        self.assertEqual(result.json()['quote']['createdAt'], quote['createdAt'])
        self.assertEqual(self.client.delete(url).status_code, 200)
        self.assertEqual(self.client.get(url).status_code, 404)

    def test_manual_quote_validation(self):
        for value in [{"quote": " "}, {"quote": "Text", "page": 0}, {"quote": "Text", "page": 1.5}, {"quote": "Text", "page": True}, {"quote": "Text", "tags": {}}, {"quote": "Text", "id": "invalid"}]:
            self.assertEqual(self.client.post('/api/manual-quotes/', value, content_type='application/json').status_code, 400)

    def test_pdf_capture_edit_preserves_identity_and_review_metadata(self):
        book = Book.objects.create(title='Source', pdf='pdfs/sample.pdf', total_pages=20,
            notes=[{"id": "legacy-quote", "quote": "Original", "note": "Before", "status": "learning", "reviewCount": 4, "createdAt": "2020-01-01"}])
        response = self.client.patch(f'/api/books/{book.id}/captures/legacy-quote/',
            {"quote": "Corrected", "note": "After", "tags": ["idea"], "page": 8}, content_type='application/json')
        self.assertEqual(response.status_code, 200)
        capture = response.json()['capture']
        self.assertEqual(capture['id'], 'legacy-quote')
        self.assertEqual(capture['status'], 'learning')
        self.assertEqual(capture['reviewCount'], 4)
        self.assertEqual(capture['createdAt'], '2020-01-01')
        self.assertEqual(capture['quote'], 'Corrected')
        self.assertEqual(capture['page'], 8)
        book.refresh_from_db()
        self.assertEqual(book.notes[0], capture)

    def test_pdf_capture_invalid_edit_is_atomic(self):
        book = Book.objects.create(title='Source', pdf='pdfs/sample.pdf', notes=[{"id": "q", "quote": "Kept"}])
        for changes in [{"quote": ""}, {"page": 0}, {"page": 1.5}, {"tags": {}}, {"status": "invalid", "quote": "Changed"}]:
            response = self.client.patch(f'/api/books/{book.id}/captures/q/', changes, content_type='application/json')
            self.assertEqual(response.status_code, 400)
        book.refresh_from_db()
        self.assertEqual(book.notes[0]['quote'], 'Kept')

    def test_document_snapshot_survives_source_edit_and_deletion(self):
        quote = self.client.post('/api/manual-quotes/', {"quote": "Original passage", "sourceTitle": "Original source"}, content_type='application/json').json()['quote']
        snapshot = {"type": "sourcedQuote", "attrs": {"key": f'manual:{quote["id"]}', "quoteId": quote['id'], "kind": "manual", "bookId": "", "quote": quote['quote'], "sourceTitle": quote['sourceTitle'], "author": "", "page": None}}
        document = self.create_document(content={"type": "doc", "content": [snapshot, {"type": "paragraph"}]})
        url = f'/api/manual-quotes/{quote["id"]}/'
        self.client.patch(url, {"quote": "New passage"}, content_type='application/json')
        self.client.delete(url)
        saved = self.client.get(f'/api/documents/{document["id"]}/').json()['document']
        self.assertEqual(saved['content']['content'][0], snapshot)
