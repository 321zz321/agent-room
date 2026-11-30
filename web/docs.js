// Turns Word (.docx) and PDF files into plain text for the room library, in the browser.
// The server never parses uploaded files: it only receives the extracted text, like a pasted document.
// Loaded on demand (public/vendor/docs.js) the first time someone picks such a file.
import * as pdfjs from 'pdfjs-dist';
import mammoth from 'mammoth/mammoth.browser.js';

pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.js';

export const kindOf = (file) => {
  const name = (file.name || '').toLowerCase();
  if (name.endsWith('.pdf') || file.type === 'application/pdf') return 'pdf';
  if (name.endsWith('.docx') || file.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx';
  return null;
};

async function pdfText(buf, maxChars) {
  const pdf = await pdfjs.getDocument({ data: buf, isEvalSupported: false }).promise;
  const pages = [];
  let total = 0;
  for (let i = 1; i <= pdf.numPages && total < maxChars; i++) {
    const content = await (await pdf.getPage(i)).getTextContent();
    let line = '', out = '';
    for (const it of content.items) {
      line += it.str;
      if (it.hasEOL) { out += `${line.trimEnd()}\n`; line = ''; }
    }
    out += line;
    pages.push(out.trim());
    total += out.length;
  }
  await pdf.destroy();
  return pages.filter(Boolean).join('\n\n');
}

async function docxText(buf) {
  const { value } = await mammoth.extractRawText({ arrayBuffer: buf });
  return value.replace(/\n{3,}/g, '\n\n').trim();
}

// Returns the text, or throws an Error with a Hebrew message for the person.
export async function extractText(file, { maxChars = 200_000 } = {}) {
  const kind = kindOf(file);
  if (!kind) throw new Error('הקובץ הזה לא נתמך');
  const buf = await file.arrayBuffer();
  const text = kind === 'pdf' ? await pdfText(buf, maxChars) : await docxText(buf);
  if (!text.trim()) throw new Error(kind === 'pdf' ? 'לא נמצא טקסט ב-PDF (אולי זה מסמך סרוק כתמונה)' : 'לא נמצא טקסט בקובץ');
  return text.slice(0, maxChars);
}
