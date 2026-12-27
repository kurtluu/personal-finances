import { getDocumentProxy } from "unpdf";
import { maxPdfSize } from "./pdf-parse";

export class PdfInputError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export async function extractStatementLines(bytes: Uint8Array): Promise<string[]> {
  if (bytes.byteLength > maxPdfSize) throw new PdfInputError("PDF exceeds the 5 MB limit.", 413);
  if (!new TextDecoder().decode(bytes.subarray(0, 1024)).includes("%PDF-")) throw new PdfInputError("Choose a valid PDF statement.");
  const lines: string[] = [];
  try {
    const document = await getDocumentProxy(new Uint8Array(bytes));
    try {
      if (document.numPages > 100) throw new PdfInputError("PDF statements must have 100 pages or fewer.");
      for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber++) {
        const page = await document.getPage(pageNumber);
        const content = await page.getTextContent();
        const items = content.items.flatMap(item => "str" in item && item.str.trim()
          ? [{ text: item.str.trim(), x: item.transform[4], y: item.transform[5] }] : []);
        items.sort((a, b) => b.y - a.y || a.x - b.x);
        for (let i = 0; i < items.length;) {
          const row = [items[i++]];
          while (i < items.length && row[0].y - items[i].y <= 2) row.push(items[i++]);
          lines.push(row.sort((a, b) => a.x - b.x).map(item => item.text).join(" "));
        }
        page.cleanup();
      }
    } finally {
      await document.loadingTask.destroy();
    }
  } catch (error) {
    if (error instanceof PdfInputError) throw error;
    throw new PdfInputError("Could not read this PDF. Choose an unlocked, text-based statement.");
  }
  if (!lines.length) throw new PdfInputError("No selectable text was found. Scanned or image-only PDFs are not supported.");
  return lines;
}
