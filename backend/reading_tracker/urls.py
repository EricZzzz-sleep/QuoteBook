from django.conf import settings
from django.contrib import admin
from django.urls import include, path, re_path
from django.views.static import serve


def serve_media(request, path):
    return serve(request, path, document_root=settings.MEDIA_ROOT)


def serve_frontend(request, path="index.html"):
    response = serve(request, path or "index.html", document_root=settings.FRONTEND_ROOT)
    response["Cache-Control"] = "no-store"
    return response


def serve_legacy_frontend(request, path):
    return serve_frontend(request, path)


FRONTEND_PATTERN = (
    r"(?:app\.js|workspace\.js|writing-store\.js|pdf-view\.js|styles\.css|service-worker\.js|"
    r"manifest\.webmanifest|index\.html|editor\.html|shelf\.html|notes\.html|"
    r"quotes\.html|study\.html|reader\.html|synthesis\.html|assets/.*|lib/.*)"
)

urlpatterns = [
    path("api/", include("books.urls")),
    re_path(r"^media/(?P<path>.*)$", serve_media),
    re_path(rf"^frontend/(?P<path>{FRONTEND_PATTERN})$", serve_legacy_frontend),
    path("", serve_frontend),
    re_path(rf"^(?P<path>{FRONTEND_PATTERN})$", serve_frontend),
]

if settings.DEBUG:
    urlpatterns.insert(0, path("admin/", admin.site.urls))
