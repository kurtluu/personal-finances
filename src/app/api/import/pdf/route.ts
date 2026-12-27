import { api, ApiError, sameSite } from "@/lib/api";
import { getDb } from "@/lib/db";
import { importStatement, previewStatement } from "@/lib/pdf";
import { maxPdfSize } from "@/lib/pdf-parse";

export const runtime = "nodejs";

export function POST(request: Request) {
  return api(async () => {
    sameSite(request);
    if (!/^multipart\/form-data\s*;/i.test(request.headers.get("content-type") ?? "")) {
      throw new ApiError("Upload a PDF statement as multipart form data.", 415);
    }
    if (Number(request.headers.get("content-length")) > maxPdfSize + 65_536) throw new ApiError("PDF exceeds the 5 MB limit.", 413);
    let form: FormData;
    try { form = await request.formData(); }
    catch { throw new ApiError("Could not read the PDF upload."); }
    const file = form.get("file");
    if (!file || typeof file === "string") throw new ApiError("Choose a PDF statement.");
    if (file.size > maxPdfSize) throw new ApiError("PDF exceeds the 5 MB limit.", 413);
    const action = form.get("action");
    if (action !== "preview" && action !== "import") throw new ApiError("Choose whether to preview or import this PDF.");
    const preview = await previewStatement(file);
    return action === "preview" ? preview : importStatement(getDb(), preview, form);
  });
}
