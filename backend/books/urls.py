from django.urls import path

from . import backup_views, synthesis_views, views, writing_views


urlpatterns = [
    path("documents/", writing_views.documents, name="documents"),
    path("documents/<str:document_id>/", writing_views.document_detail, name="document_detail"),
    path("clusters/", synthesis_views.clusters_collection, name="clusters_collection"),
    path("clusters/<str:cluster_id>/", synthesis_views.cluster_detail, name="cluster_detail"),
    path("manual-quotes/", writing_views.manual_quotes, name="manual_quotes"),
    path("manual-quotes/<str:quote_id>/", writing_views.manual_quote_detail, name="manual_quote_detail"),
    path("sources/", writing_views.sources_collection, name="sources_collection"),
    path("sources/<str:source_id>/", writing_views.source_detail, name="source_detail"),
    path("backup/", backup_views.backup_export, name="backup_export"),
    path("backup/full.zip", backup_views.backup_export_zip, name="backup_export_zip"),
    path("backup/restore/", backup_views.backup_restore, name="backup_restore"),
    path("backup/restore-zip/", backup_views.backup_restore_zip, name="backup_restore_zip"),
    path("stats/", views.library_stats, name="library_stats"),
    path("books/", views.books_collection, name="books_collection"),
    path("books/<str:book_id>/", views.book_detail, name="book_detail"),
    path("books/<str:book_id>/pdf/", views.book_reattach_pdf, name="book_reattach_pdf"),
    path("books/<str:book_id>/activity/", views.book_activity, name="book_activity"),
    path("books/<str:book_id>/captures/", views.book_captures, name="book_captures"),
    path("books/<str:book_id>/captures/<str:capture_id>/", views.book_capture_detail, name="book_capture_detail"),
]
