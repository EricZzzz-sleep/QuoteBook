#!/usr/bin/env node
/**
 * Deterministically copies locked offline vendor assets (PDF.js, jsPDF, Tesseract.js + eng model,
 * and Literata + DM Sans WOFF2 fonts) from node_modules into frontend/assets/vendor/.
 */
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const vendorDir = path.join(root, "frontend", "assets", "vendor");

fs.rmSync(vendorDir, { recursive: true, force: true });

function copyFile(srcRel, destRel) {
  const src = path.join(root, srcRel);
  const dest = path.join(vendorDir, destRel);
  if (!fs.existsSync(src)) {
    throw new Error(`Missing vendor source file: ${srcRel}`);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

// 1. PDF.js 4.10.38
copyFile("node_modules/pdfjs-dist/build/pdf.min.mjs", "pdfjs/pdf.min.mjs");
copyFile("node_modules/pdfjs-dist/build/pdf.worker.min.mjs", "pdfjs/pdf.worker.min.mjs");

// 2. jsPDF 2.5.1
copyFile("node_modules/jspdf/dist/jspdf.umd.min.js", "jspdf/jspdf.umd.min.js");

// 3. Tesseract.js 5 + LSTM WASM cores + local English traineddata
copyFile("node_modules/tesseract.js/dist/tesseract.min.js", "tesseract/tesseract.min.js");
copyFile("node_modules/tesseract.js/dist/worker.min.js", "tesseract/worker.min.js");
copyFile("node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js", "tesseract/tesseract-core-simd-lstm.wasm.js");
copyFile("node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js", "tesseract/tesseract-core-lstm.wasm.js");
copyFile("node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", "tesseract/lang/eng.traineddata.gz");

// 4. Local WOFF2 fonts (Literata + DM Sans, Latin subset)
const fontFiles = [
  ["@fontsource/dm-sans/files/dm-sans-latin-400-normal.woff2", "fonts/dm-sans-latin-400-normal.woff2", "DM Sans", 400, "normal"],
  ["@fontsource/dm-sans/files/dm-sans-latin-500-normal.woff2", "fonts/dm-sans-latin-500-normal.woff2", "DM Sans", 500, "normal"],
  ["@fontsource/dm-sans/files/dm-sans-latin-600-normal.woff2", "fonts/dm-sans-latin-600-normal.woff2", "DM Sans", 600, "normal"],
  ["@fontsource/dm-sans/files/dm-sans-latin-700-normal.woff2", "fonts/dm-sans-latin-700-normal.woff2", "DM Sans", 700, "normal"],
  ["@fontsource/literata/files/literata-latin-400-normal.woff2", "fonts/literata-latin-400-normal.woff2", "Literata", 400, "normal"],
  ["@fontsource/literata/files/literata-latin-400-italic.woff2", "fonts/literata-latin-400-italic.woff2", "Literata", 400, "italic"],
  ["@fontsource/literata/files/literata-latin-500-normal.woff2", "fonts/literata-latin-500-normal.woff2", "Literata", 500, "normal"],
  ["@fontsource/literata/files/literata-latin-600-normal.woff2", "fonts/literata-latin-600-normal.woff2", "Literata", 600, "normal"],
];

const cssRules = [];
for (const [srcPkg, destRel, family, weight, style] of fontFiles) {
  copyFile(path.join("node_modules", srcPkg), destRel);
  const fileName = path.basename(destRel);
  cssRules.push(`@font-face {
  font-family: "${family}";
  font-style: ${style};
  font-weight: ${weight};
  font-display: swap;
  src: url("./${fileName}") format("woff2");
}`);
}

fs.writeFileSync(path.join(vendorDir, "fonts", "fonts.css"), cssRules.join("\n\n") + "\n", "utf8");

let totalBytes = 0;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else totalBytes += fs.statSync(full).size;
  }
}
walk(vendorDir);
console.log(`Built frontend/assets/vendor/ (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
