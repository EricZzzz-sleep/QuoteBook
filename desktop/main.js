const { app, BrowserWindow, dialog, shell } = require("electron");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const {
  DEFAULT_DESKTOP_PORT,
  isAllowedExternalUrl,
  isAppOrigin,
  resolvePort,
} = require("./policy.js");

app.commandLine.appendSwitch("high-dpi-support", "1");

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

let backendProcess;
let mainWindow;
let backendPort;
let isStarting = false;
let isQuitting = false;
let isStoppingBackend = false;

function isDev() {
  return !app.isPackaged;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}

function portConfigPath(dataDir) {
  return path.join(dataDir, "backend-port.json");
}

function readSavedPort(dataDir) {
  try {
    const raw = fs.readFileSync(portConfigPath(dataDir), "utf8");
    const parsed = JSON.parse(raw);
    return Number.isInteger(parsed?.port) ? parsed.port : null;
  } catch {
    return null;
  }
}

function writeSavedPort(dataDir, port) {
  fs.writeFileSync(portConfigPath(dataDir), JSON.stringify({ port }, null, 2), "utf8");
}

function backendExecutablePath() {
  const executable = process.platform === "win32" ? "quotebook-backend.exe" : "quotebook-backend";
  return path.join(process.resourcesPath, "backend", executable);
}

function backendDevCommand(port, dataDir) {
  const localVenv = process.platform === "win32"
    ? path.join(__dirname, "..", ".venv", "Scripts", "python.exe")
    : path.join(__dirname, "..", ".venv", "bin", "python");
  const python = fs.existsSync(localVenv)
    ? localVenv
    : (process.platform === "win32" ? "python" : "python3");
  return {
    command: python,
    args: [
      path.join(__dirname, "backend_launcher.py"),
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--data-dir",
      dataDir,
    ],
    options: { cwd: path.join(__dirname, "..") },
  };
}

function backendPackagedCommand(port, dataDir) {
  return {
    command: backendExecutablePath(),
    args: ["--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir],
    options: {},
  };
}

function isWindowAlive(window) {
  try {
    return Boolean(window && !window.isDestroyed());
  } catch {
    return false;
  }
}

function sendToMainWindow(channel, ...args) {
  const window = mainWindow;
  try {
    if (!isWindowAlive(window)) return false;
    const { webContents } = window;
    if (!webContents || webContents.isDestroyed()) return false;
    webContents.send(channel, ...args);
    return true;
  } catch {
    if (mainWindow === window) mainWindow = null;
    return false;
  }
}

function showMainWindow() {
  const window = mainWindow;
  try {
    if (!isWindowAlive(window)) return false;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  } catch {
    if (mainWindow === window) mainWindow = null;
    return false;
  }
}

function waitForBackend(port, timeoutMs = 30000) {
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const check = () => {
      const request = http.get(`http://127.0.0.1:${port}/api/books/`, (response) => {
        response.resume();
        resolve();
      });

      request.on("error", () => {
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error("QuoteBook backend did not start in time."));
          return;
        }
        setTimeout(check, 350);
      });
      request.setTimeout(1000, () => request.destroy());
    };

    check();
  });
}

async function startBackend() {
  const dataDir = app.getPath("userData");
  fs.mkdirSync(dataDir, { recursive: true });

  const saved = readSavedPort(dataDir);
  const resolution = await resolvePort({
    saved,
    preferred: DEFAULT_DESKTOP_PORT,
    isFree: isPortFree,
  });

  if (!resolution.ok) {
    throw new Error(resolution.message);
  }

  const port = resolution.port;
  if (!resolution.persisted) {
    writeSavedPort(dataDir, port);
  }

  const backend = isDev() ? backendDevCommand(port, dataDir) : backendPackagedCommand(port, dataDir);
  backendProcess = spawn(backend.command, backend.args, {
    ...backend.options,
    env: {
      ...process.env,
      QUOTEBOOK_DATA_DIR: dataDir,
      QUOTEBOOK_DEBUG: "0",
      // Lets the backend date reading activity in the user's own time zone
      // (Windows has no /etc/localtime for Python to read).
      QUOTEBOOK_TIME_ZONE: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
      PORT: String(port),
    },
    stdio: isDev() ? "inherit" : "pipe",
    windowsHide: true,
  });

  backendProcess.on("exit", (code) => {
    const shouldNotify = code !== 0 && !isQuitting && !isStoppingBackend;
    backendProcess = null;
    backendPort = null;
    isStoppingBackend = false;
    if (shouldNotify) sendToMainWindow("backend-exited", code);
  });

  await waitForBackend(port);
  backendPort = port;
  return port;
}

async function createWindow(port) {
  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    title: "QuoteBook",
    backgroundColor: "#f7f4ef",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow = window;

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  window.webContents.on("will-navigate", (event, url) => {
    if (!isAppOrigin(url, port)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        shell.openExternal(url);
      }
    }
  });

  await window.loadURL(`http://127.0.0.1:${port}/`);
}

function stopBackend() {
  if (!backendProcess || backendProcess.killed) {
    backendProcess = null;
    backendPort = null;
    return;
  }
  isStoppingBackend = true;
  backendProcess.kill();
  backendProcess = null;
  backendPort = null;
}

async function startApp() {
  if (isStarting) return;

  if (isWindowAlive(mainWindow)) {
    showMainWindow();
    return;
  }

  isStarting = true;
  try {
    const port = backendPort || await startBackend();
    await createWindow(port);
  } catch (error) {
    dialog.showErrorBox("QuoteBook could not start", error.message);
    app.quit();
  } finally {
    isStarting = false;
  }
}

if (gotSingleInstanceLock) {
  app.on("second-instance", () => {
    if (!showMainWindow()) {
      startApp();
    }
  });

  app.whenReady().then(() => {
    startApp();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0 || !isWindowAlive(mainWindow)) {
        startApp();
      } else {
        showMainWindow();
      }
    });
  });

  app.on("before-quit", () => {
    isQuitting = true;
    stopBackend();
  });

  app.on("window-all-closed", () => {
    app.quit();
  });
}
