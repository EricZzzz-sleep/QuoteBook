import os
import secrets
import sys
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


BASE_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = Path(os.environ.get("QUOTEBOOK_DATA_DIR", BASE_DIR)).expanduser().resolve()
DATA_DIR.mkdir(parents=True, exist_ok=True)

if os.environ.get("QUOTEBOOK_FRONTEND_ROOT"):
    FRONTEND_ROOT = Path(os.environ["QUOTEBOOK_FRONTEND_ROOT"]).expanduser().resolve()
elif getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    FRONTEND_ROOT = Path(sys._MEIPASS) / "frontend"
else:
    FRONTEND_ROOT = BASE_DIR.parent / "frontend"


def load_or_create_secret_key(data_dir: Path) -> str:
    env_key = os.environ.get("QUOTEBOOK_SECRET_KEY", "").strip()
    if env_key:
        return env_key
    key_file = data_dir / "secret_key"
    if key_file.exists():
        stored = key_file.read_text(encoding="utf-8").strip()
        if len(stored) >= 32:
            return stored
    generated = secrets.token_urlsafe(48)
    data_dir.mkdir(parents=True, exist_ok=True)
    key_file.write_text(generated, encoding="utf-8")
    try:
        os.chmod(key_file, 0o600)
    except OSError:
        pass
    return generated


def detect_local_timezone() -> str:
    candidates = []
    # Set by the desktop app from the OS (Intl API), which is the only reliable
    # source on Windows, where /etc/localtime does not exist.
    app_tz = os.environ.get("QUOTEBOOK_TIME_ZONE", "").strip()
    if app_tz:
        candidates.append(app_tz)
    tz_env = os.environ.get("TZ", "").strip()
    if tz_env:
        candidates.append(tz_env.lstrip(":"))
    localtime = Path("/etc/localtime")
    if localtime.is_symlink():
        target = str(localtime.resolve())
        marker = "zoneinfo/"
        if marker in target:
            candidates.append(target.split(marker, 1)[1])
    tz_file = Path("/etc/timezone")
    if tz_file.exists():
        candidates.append(tz_file.read_text(encoding="utf-8").strip())
    for name in candidates:
        if not name:
            continue
        try:
            ZoneInfo(name)
            return name
        except ZoneInfoNotFoundError:
            continue
    return "UTC"


SECRET_KEY = load_or_create_secret_key(DATA_DIR)
DEBUG = os.environ.get("QUOTEBOOK_DEBUG", "").strip().lower() in {"1", "true", "yes"}
ALLOWED_HOSTS = ["localhost", "127.0.0.1"]

QUOTEBOOK_MAX_UPLOAD_MB = max(int(os.environ.get("QUOTEBOOK_MAX_UPLOAD_MB", "300")), 1)
QUOTEBOOK_MAX_UPLOAD_BYTES = QUOTEBOOK_MAX_UPLOAD_MB * 1024 * 1024
# JSON bodies (backup restore in particular) may be up to 50 MB; Django's
# 2.5 MB default would otherwise reject ordinary backups with a bare 400.
DATA_UPLOAD_MAX_MEMORY_SIZE = 50 * 1024 * 1024

INSTALLED_APPS = [
    "django.contrib.admin",
    "django.contrib.auth",
    "django.contrib.contenttypes",
    "django.contrib.sessions",
    "django.contrib.messages",
    "django.contrib.staticfiles",
    "books",
]

MIDDLEWARE = [
    "django.middleware.security.SecurityMiddleware",
    "books.middleware.SameOriginApiMiddleware",
    "django.contrib.sessions.middleware.SessionMiddleware",
    "django.middleware.common.CommonMiddleware",
    "django.middleware.csrf.CsrfViewMiddleware",
    "django.contrib.auth.middleware.AuthenticationMiddleware",
    "django.contrib.messages.middleware.MessageMiddleware",
    "django.middleware.clickjacking.XFrameOptionsMiddleware",
]

ROOT_URLCONF = "reading_tracker.urls"

TEMPLATES = [
    {
        "BACKEND": "django.template.backends.django.DjangoTemplates",
        "DIRS": [],
        "APP_DIRS": True,
        "OPTIONS": {
            "context_processors": [
                "django.template.context_processors.request",
                "django.contrib.auth.context_processors.auth",
                "django.contrib.messages.context_processors.messages",
            ],
        },
    },
]

WSGI_APPLICATION = "reading_tracker.wsgi.application"

DATABASES = {
    "default": {
        "ENGINE": "django.db.backends.sqlite3",
        "NAME": DATA_DIR / "db.sqlite3",
        "OPTIONS": {
            "timeout": 30,
            "transaction_mode": "IMMEDIATE",
            "init_command": "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=30000;",
        },
        "TEST": {
            "NAME": str(DATA_DIR / "test_db.sqlite3"),
        },
    }
}

LANGUAGE_CODE = "en-us"
TIME_ZONE = detect_local_timezone()
USE_I18N = True
USE_TZ = True

STATIC_URL = "static/"
MEDIA_URL = "/media/"
MEDIA_ROOT = DATA_DIR / "uploads"
MEDIA_ROOT.mkdir(parents=True, exist_ok=True)

DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
