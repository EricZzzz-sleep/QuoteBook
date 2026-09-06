"""Run browser tests against disposable data, never the user's notebook."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

root = Path(__file__).resolve().parent.parent
with tempfile.TemporaryDirectory(prefix="quotebook-browser-tests-") as data:
    env = {**os.environ, "QUOTEBOOK_DATA_DIR": data}
    subprocess.run([sys.executable, str(root / "backend/manage.py"), "migrate", "--noinput"], env=env, check=True, stdout=subprocess.DEVNULL)
    try:
        subprocess.run([sys.executable, str(root / "backend/manage.py"), "runserver", "127.0.0.1:8771", "--noreload"], env=env, check=True)
    except KeyboardInterrupt:
        pass
