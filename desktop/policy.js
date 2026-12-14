"use strict";

const DEFAULT_DESKTOP_PORT = 47821;
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function isAllowedExternalUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

function isAppOrigin(rawUrl, port) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === "http:"
      && parsed.hostname === "127.0.0.1"
      && parsed.port === String(port);
  } catch {
    return false;
  }
}

async function resolvePort({ saved = null, preferred = DEFAULT_DESKTOP_PORT, isFree }) {
  if (typeof isFree !== "function") {
    throw new TypeError("isFree predicate function is required.");
  }

  const hasSaved = Number.isInteger(saved) && saved >= 1024 && saved <= 65535;
  const targetPort = hasSaved ? saved : preferred;
  const free = await isFree(targetPort);

  if (free) {
    return { ok: true, port: targetPort, persisted: hasSaved };
  }

  if (hasSaved) {
    return {
      ok: false,
      port: targetPort,
      reason: "saved-port-busy",
      message: `QuoteBook needs local port ${targetPort} so your browser-stored drafts remain accessible, but another application is currently using it. Close the conflicting application and reopen QuoteBook.`,
    };
  }

  return {
    ok: false,
    port: targetPort,
    reason: "preferred-port-busy",
    message: `QuoteBook could not start because its default local port (${targetPort}) is currently in use by another application. Close the conflicting application and reopen QuoteBook.`,
  };
}

module.exports = {
  DEFAULT_DESKTOP_PORT,
  isAllowedExternalUrl,
  isAppOrigin,
  resolvePort,
};
