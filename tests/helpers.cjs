const { expect } = require('@playwright/test');

async function gotoReady(page, path) {
  await page.goto(path);
  await page.waitForSelector('html[data-ready="true"]', { timeout: 15000 });
}

function pdfBuffer(title = 'Source') {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '', '<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>'];
  const pages = [];
  for (let i = 1; i <= 4; i++) {
    const stream = `BT /F1 25 Tf 60 700 Td (${title}) Tj 0 -45 Td /F1 14 Tf (A passage worth keeping and thinking about.) Tj 0 -30 Td (Page ${i}) Tj ET`;
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
    const content = objects.length;
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`);
    pages.push(objects.length);
  }
  objects[1] = `<< /Type /Pages /Count 4 /Kids [${pages.map(id => `${id} 0 R`).join(' ')}] >>`;
  let pdf = '%PDF-1.4\n'; const offsets = [0];
  objects.forEach((object, index) => { offsets.push(pdf.length); pdf += `${index + 1} 0 obj\n${object}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n` + offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(pdf);
}

async function clearBackend(request) {
  for (const [path, key] of [['documents', 'documents'], ['clusters', 'clusters'], ['manual-quotes', 'quotes'], ['sources', 'sources'], ['books', 'books']]) {
    const res = await request.get(`/api/${path}/`);
    if (!res.ok()) continue;
    const data = await res.json();
    for (const record of data[key] || []) await request.delete(`/api/${path}/${record.id}/`);
  }
}

module.exports = { gotoReady, pdfBuffer, clearBackend, expect };
