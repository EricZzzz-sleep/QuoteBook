.PHONY: install migrate run harness harness-fast desktop-check desktop-backend desktop-mac desktop-win

PYTHON ?= python3
PORT ?= 8000

install:
	$(PYTHON) run.py --install-only

migrate:
	cd backend && $(PYTHON) manage.py migrate

run:
	QUOTEBOOK_DEBUG=1 PORT=$(PORT) $(PYTHON) run.py

harness:
	$(PYTHON) scripts/harness.py --all --phase 0

harness-fast:
	$(PYTHON) scripts/harness.py --fast --phase 0

desktop-check:
	node --check desktop/main.js
	node --check scripts/create_desktop_icons.js
	node --check scripts/run_pyinstaller.js
	node --check scripts/sign_mac_app.js
	node --check scripts/notarize_mac_app.js
	node --check scripts/enable_notarization.js
	bash -n scripts/create_mac_dmg_fallback.sh
	$(PYTHON) -m py_compile desktop/backend_launcher.py
	$(PYTHON) -m py_compile scripts/create_desktop_icons.py

desktop-backend:
	$(PYTHON) -m pip install -r backend/requirements-desktop.txt
	npm run build:backend

desktop-mac:
	npm run build:mac

desktop-win:
	npm run build:win
