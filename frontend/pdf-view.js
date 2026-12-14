/**
 * Reusable PDF rendering & 2-tier highlight module (anchor rects + fuzzy text-layer match).
 * Shared by Live Source Peek (Phase 2), Reading Room (Phase 4), and Compare Split View (Phase 4).
 */
const PDF_JS_URL = "./assets/vendor/pdfjs/pdf.min.mjs";
const PDF_WORKER_URL = "./assets/vendor/pdfjs/pdf.worker.min.mjs";

let pdfjsPromise;
const pdfDocCache = new Map();

export async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import(PDF_JS_URL).then((pdfjs) => {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(PDF_WORKER_URL, window.location.href).href;
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

export async function getBookPdfBuffer(book) {
  if (book?.pdfBlob) {
    return book.pdfBlob.arrayBuffer();
  }
  if (book?.pdfUrl) {
    const response = await fetch(book.pdfUrl);
    if (!response.ok) throw new Error("The saved PDF could not be loaded.");
    return response.arrayBuffer();
  }
  throw new Error("This book does not have a saved PDF.");
}

export async function openPdfDocument(book) {
  const key = `${book.id}:${book.pdfUrl || "blob"}:${book.updatedAt || ""}`;
  if (pdfDocCache.has(key)) return pdfDocCache.get(key);
  const pdfjs = await loadPdfJs();
  const buffer = await getBookPdfBuffer(book);
  const pdf = await pdfjs.getDocument({ data: buffer.slice(0) }).promise;
  pdfDocCache.set(key, pdf);
  if (pdfDocCache.size > 8) {
    const firstKey = pdfDocCache.keys().next().value;
    pdfDocCache.delete(firstKey);
  }
  return pdf;
}

function normalizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function highlightMatchingTextInLayer(textLayer, query, color = "cover-teal") {
  if (!textLayer || !query) return 0;
  const spans = [...textLayer.querySelectorAll("span")];
  spans.forEach((span) => {
    span.classList.remove("text-match-highlight");
    delete span.dataset.highlightColor;
  });

  const target = normalizeWords(query);
  if (!target) return 0;

  // Build concatenated text map across spans to match phrases spanning multiple PDF text items
  const spanInfos = [];
  let combined = "";
  for (const span of spans) {
    const norm = normalizeWords(span.textContent);
    if (!norm) continue;
    const start = combined.length ? combined.length + 1 : 0;
    combined += (combined.length ? " " : "") + norm;
    spanInfos.push({ span, start, end: combined.length, norm });
  }

  let matched = 0;
  const idx = combined.indexOf(target);
  if (idx !== -1) {
    const endIdx = idx + target.length;
    for (const info of spanInfos) {
      if (info.end > idx && info.start < endIdx) {
        info.span.classList.add("text-match-highlight");
        info.span.dataset.highlightColor = color;
        matched++;
      }
    }
  } else {
    // Fallback: token overlap match for partial OCR / hyphenated PDF lines
    const tokens = [...new Set(target.split(" ").filter((w) => w.length >= 4))];
    if (tokens.length) {
      for (const info of spanInfos) {
        const hits = tokens.filter((t) => info.norm.includes(t)).length;
        if (hits >= Math.min(2, tokens.length)) {
          info.span.classList.add("text-match-highlight");
          info.span.dataset.highlightColor = color;
          matched++;
        }
      }
    }
  }

  const first = textLayer.querySelector(".text-match-highlight");
  if (first && typeof first.scrollIntoView === "function") {
    first.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  return matched;
}

export function renderAnchorOverlays(highlightLayer, items, width, height, onHighlightClick) {
  if (!highlightLayer) return 0;
  highlightLayer.innerHTML = "";
  highlightLayer.style.width = `${width}px`;
  highlightLayer.style.height = `${height}px`;
  let rendered = 0;
  for (const item of items || []) {
    const rects = item.rects || [];
    for (const rect of rects) {
      const div = document.createElement("button");
      div.type = "button";
      div.className = `pdf-anchor-highlight ${/^cover-[a-z]+$/.test(item.color || "") ? item.color : "cover-teal"}`;
      div.dataset.anchorQuoteId = item.quoteId || "";
      div.setAttribute("aria-label", `Highlight: ${(item.quote || "").slice(0, 80)}`);
      div.style.left = `${rect.x * width}px`;
      div.style.top = `${rect.y * height}px`;
      div.style.width = `${Math.max(rect.w * width, 4)}px`;
      div.style.height = `${Math.max(rect.h * height, 4)}px`;
      if (onHighlightClick) {
        div.onclick = (event) => {
          event.stopPropagation();
          onHighlightClick(item);
        };
      }
      highlightLayer.append(div);
      rendered++;
    }
  }
  return rendered;
}

export async function renderPdfPage({
  pdf,
  pageNumber,
  canvas,
  textLayer,
  highlightLayer = null,
  maxWidth = 420,
  maxHeight = 560,
  zoom = 1,
  anchorItems = [],
  highlightQuery = "",
  highlightColor = "cover-teal",
  onHighlightClick = null,
}) {
  const pdfjs = await loadPdfJs();
  const safePage = Math.min(Math.max(Math.floor(Number(pageNumber) || 1), 1), pdf.numPages);
  const page = await pdf.getPage(safePage);
  const baseViewport = page.getViewport({ scale: 1 });
  const fitScale = Math.min(Math.max(maxWidth, 160) / baseViewport.width, Math.max(maxHeight, 200) / baseViewport.height);
  const scale = Math.max(fitScale * zoom, 0.25);
  const viewport = page.getViewport({ scale });

  const pixelRatio = Math.min(Math.max(window.devicePixelRatio || 1, 1), 3);
  const cssWidth = Math.floor(viewport.width);
  const cssHeight = Math.floor(viewport.height);

  canvas.width = Math.floor(cssWidth * pixelRatio);
  canvas.height = Math.floor(cssHeight * pixelRatio);
  canvas.style.width = `${cssWidth}px`;
  canvas.style.height = `${cssHeight}px`;

  const ctx = canvas.getContext("2d");
  await page.render({
    canvasContext: ctx,
    transform: pixelRatio === 1 ? null : [pixelRatio, 0, 0, pixelRatio, 0, 0],
    viewport,
  }).promise;

  let textFound = false;
  if (textLayer) {
    textLayer.innerHTML = "";
    textLayer.style.width = `${cssWidth}px`;
    textLayer.style.height = `${cssHeight}px`;
    const textContent = await page.getTextContent();
    const items = textContent.items.filter((item) => (item.str || "").trim());
    textFound = items.map((i) => i.str).join(" ").trim().length >= 4;
    for (const item of items) {
      const transform = pdfjs.Util.transform(viewport.transform, item.transform);
      const angle = Math.atan2(transform[1], transform[0]);
      const fontHeight = Math.hypot(transform[2], transform[3]) || Math.hypot(transform[0], transform[1]) || 12;
      const width = Math.max((item.width || item.str.length * fontHeight * 0.45) * viewport.scale, fontHeight);
      const span = document.createElement("span");
      span.textContent = item.str;
      span.style.left = `${transform[4]}px`;
      span.style.top = `${transform[5] - fontHeight}px`;
      span.style.width = `${Math.max(width, 1)}px`;
      span.style.height = `${Math.max(fontHeight, 1)}px`;
      span.style.fontSize = `${Math.max(fontHeight, 1)}px`;
      span.style.transform = angle ? `rotate(${angle}rad)` : "";
      textLayer.append(span);
    }
  }

  let highlightCount = 0;
  const pageAnchors = (anchorItems || []).filter((item) => (item.rects || []).some((r) => Number(r.page || safePage) === safePage));
  if (highlightLayer && pageAnchors.length) {
    highlightCount = renderAnchorOverlays(
      highlightLayer,
      pageAnchors.map((item) => ({ ...item, rects: item.rects.filter((r) => Number(r.page || safePage) === safePage) })),
      cssWidth,
      cssHeight,
      onHighlightClick
    );
  } else if (highlightLayer) {
    highlightLayer.innerHTML = "";
  }

  // Tier 2 fallback: fuzzy text-layer highlight when no anchor rects exist for this quote
  if (!highlightCount && textLayer && highlightQuery) {
    highlightCount = highlightMatchingTextInLayer(textLayer, highlightQuery, highlightColor);
  }

  return { pageNumber: safePage, width: cssWidth, height: cssHeight, viewport, textFound, highlightCount };
}
