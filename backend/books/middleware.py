"""Same-origin & cross-site protection middleware for QuoteBook local API."""

from __future__ import annotations

from urllib.parse import urlsplit

from django.http import JsonResponse


MUTATING_METHODS = {"POST", "PATCH", "DELETE", "PUT"}
LOCAL_HOSTS = {"localhost", "127.0.0.1"}


class SameOriginApiMiddleware:
    """Reject cross-site and cross-origin mutations even on simple requests."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        if request.method in MUTATING_METHODS:
            sec_fetch_site = (request.headers.get("Sec-Fetch-Site") or "").strip().lower()
            if sec_fetch_site == "cross-site":
                return JsonResponse({"error": "Cross-site requests are forbidden."}, status=403)

            origin = (request.headers.get("Origin") or "").strip()
            if origin:
                if not self._is_same_local_origin(origin, request):
                    return JsonResponse({"error": "Cross-origin requests are forbidden."}, status=403)

        return self.get_response(request)

    @staticmethod
    def _is_same_local_origin(origin: str, request) -> bool:
        try:
            parsed = urlsplit(origin)
        except ValueError:
            return False
        if parsed.scheme not in {"http", "https"}:
            return False
        if (parsed.hostname or "").lower() not in LOCAL_HOSTS:
            return False
        request_host = (request.get_host() or "").lower()
        return parsed.scheme.lower() == request.scheme.lower() and parsed.netloc.lower() == request_host
