import threading
from concurrent.futures import ThreadPoolExecutor

from django.db import connections
from django.test import Client, TransactionTestCase

from .models import Book


class BookConcurrencyTests(TransactionTestCase):
    def test_concurrent_captures_and_page_turns_do_not_lose_updates(self):
        book = Book.objects.create(
            title="Concurrent Book",
            file_name="concurrent.pdf",
            pdf="pdfs/concurrent.pdf",
            total_pages=100,
            current_page=1,
        )
        book_id = str(book.id)
        barrier = threading.Barrier(40)
        errors = []

        def save_capture(index):
            try:
                client = Client()
                barrier.wait(timeout=10)
                resp = client.post(
                    f"/api/books/{book_id}/captures/",
                    data={"type": "notes", "quote": f"Concurrent quote {index}", "page": (index % 10) + 1},
                    content_type="application/json",
                )
                if resp.status_code != 201:
                    errors.append(f"capture {index}: status={resp.status_code} body={resp.content}")
            except Exception as exc:
                errors.append(f"capture {index}: {exc!r}")
            finally:
                connections.close_all()

        def flip_page(index):
            try:
                client = Client()
                barrier.wait(timeout=10)
                resp = client.patch(
                    f"/api/books/{book_id}/",
                    data={"currentPage": index + 2},
                    content_type="application/json",
                )
                if resp.status_code != 200:
                    errors.append(f"page {index}: status={resp.status_code} body={resp.content}")
            except Exception as exc:
                errors.append(f"page {index}: {exc!r}")
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=40) as pool:
            futures = [pool.submit(save_capture, i) for i in range(20)]
            futures += [pool.submit(flip_page, i) for i in range(20)]
            for future in futures:
                future.result()

        self.assertEqual(errors, [], f"Concurrency errors occurred: {errors[:5]}")
        book.refresh_from_db()
        quotes = {entry["quote"] for entry in book.notes}
        self.assertEqual(len(book.notes), 20)
        for i in range(20):
            self.assertIn(f"Concurrent quote {i}", quotes)
