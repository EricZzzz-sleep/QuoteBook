from django.urls import path

from . import views, writing_views


urlpatterns = [
    path("documents/", writing_views.documents, name="documents"),
    path("documents/<str:document_id>/", writing_views.document_detail, name="document_detail"),
    path("manual-quotes/", writing_views.manual_quotes, name="manual_quotes"),
    path("manual-quotes/<str:quote_id>/", writing_views.manual_quote_detail, name="manual_quote_detail"),
    path("stats/", views.library_stats, name="library_stats"),
    path("books/", views.books_collection, name="books_collection"),
    path("books/<str:book_id>/", views.book_detail, name="book_detail"),
    path("books/<str:book_id>/activity/", views.book_activity, name="book_activity"),
    path("books/<str:book_id>/captures/", views.book_captures, name="book_captures"),
    path("books/<str:book_id>/captures/<str:capture_id>/", views.book_capture_detail, name="book_capture_detail"),
]
