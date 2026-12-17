import { requestUrl } from "obsidian";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import { extractPageTexts } from "../core/slideHash";
import { extractLectureMaterialContext } from "../core/lectureMaterial";
import type { ImageInput, LectureMaterialContext, VisionImageRef } from "../types";
import type { GrayImage, PageLayout } from "../core/prep/SlideAnalyzer";
import { ANALYSIS_LONG_EDGE, extractPageLayouts, rgbaToGray } from "../core/prep/pageLayout";

export class PdfProcessor {
  /**
   * `workerSrc`: the URL PDF.js starts a module worker from for each
   * document. The plugin passes the Blob URL of the worker bundled into
   * main.js (`createPdfWorkerUrl` in ./pdfWorker); the Synced Viewer's
   * documents use the same setting.
   */
  constructor(workerSrc: string) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = workerSrc;
  }

  async downloadPdf(pdfUrl: string): Promise<ArrayBuffer> {
    try {
      const response = await requestUrl({
        url: pdfUrl,
        method: "GET",
      });
      return response.arrayBuffer;
    } catch {
      throw new Error(
        "PDF 다운로드에 실패했습니다. 서명된 URL이 만료되었을 수 있습니다."
      );
    }
  }

  async extractLectureMaterialContext(
    pdfData: ArrayBuffer,
    seedText: string,
    onProgress?: (page: number, total: number) => void
  ): Promise<LectureMaterialContext | null> {
    try {
      const pdf = await pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
      try {
        return await extractLectureMaterialContext(pdf, seedText, onProgress);
      } finally {
        await pdf.destroy();
      }
    } catch (e) {
      console.warn("[Alt2Obs] PDF text extraction failed:", e);
      return null;
    }
  }

  /**
   * Open the PDF and return its page count. Returns 0 on failure (logs warning).
   * Used by `PerSlideCommentaryGenerator` to bound the slide loop.
   */
  async getPageCount(pdfData: ArrayBuffer): Promise<number> {
    try {
      const pdf = await pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
      const count = pdf.numPages;
      await pdf.destroy();
      return count;
    } catch (e) {
      console.warn("[Alt2Obs] getPageCount failed:", e);
      return 0;
    }
  }

  /**
   * Text layer of every page (index 0 = page 1, null = unreadable page),
   * used for the slide hash. Throws only if the PDF itself cannot be opened.
   */
  async getPageTexts(pdfData: ArrayBuffer): Promise<Array<string | null>> {
    const pdf = await pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
    try {
      return await extractPageTexts(pdf);
    } finally {
      await pdf.destroy();
    }
  }

  /** Text layers with line breaks (alignment input, spec 4.3); no rendering. */
  async getPageLayouts(pdfData: ArrayBuffer): Promise<PageLayout[]> {
    const pdf = await pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
    try {
      return await extractPageLayouts(pdf);
    } finally {
      await pdf.destroy();
    }
  }

  /**
   * Render the requested PDF pages to base64 PNG images, scaled to fit
   * `maxWidth` while preserving aspect ratio (capped at scale=2 to avoid
   * gigantic outputs on already-large slides). Failures on individual pages
   * are isolated (logged + skipped); the surrounding catch handles a full
   * setup failure (returns []).
   *
   * Reused by `PerSlideCommentaryGenerator` for per-slide multimodal LLM
   * input.
   */
  async renderPagesToImages(
    pdfData: ArrayBuffer,
    pageNums: number[],
    maxWidth = 1024
  ): Promise<VisionImageRef[]> {
    if (!pageNums.length) return [];
    try {
      const pdf = await pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
      const results: VisionImageRef[] = [];

      for (const pageNum of pageNums) {
        if (pageNum < 1 || pageNum > pdf.numPages) continue;
        try {
          const page = await pdf.getPage(pageNum);
          const baseViewport = page.getViewport({ scale: 1 });
          const scale = Math.min(maxWidth / baseViewport.width, 2);
          const viewport = page.getViewport({ scale });

          const canvas = createEl("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          // Opaque white page: a transparent PNG is unreadable on a dark theme.
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);

          await page.render({ canvasContext: ctx, viewport }).promise;
          const dataUrl = canvas.toDataURL("image/png");
          const base64 = dataUrl.replace(/^data:image\/png;base64,/, "");
          results.push({ pageNum, base64Png: base64 });
          canvas.width = 0;
          canvas.height = 0;
        } catch (pageErr) {
          console.warn(
            `[Alt2Obs] PDF page ${pageNum} render failed:`,
            pageErr
          );
        }
      }

      await pdf.destroy();
      return results;
    } catch (e) {
      console.warn("[Alt2Obs] PDF page render setup failed:", e);
      return [];
    }
  }

  /**
   * Text layouts and small grayscale renders of every page for SlideAnalyzer
   * (spec 5.1). One document open; a page that fails to render gets null.
   */
  async analyzeForPrep(
    pdfData: ArrayBuffer,
    onProgress?: (page: number, total: number) => void
  ): Promise<{ layouts: PageLayout[]; grays: Array<GrayImage | null> }> {
    const pdf = await pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
    try {
      const layouts = await extractPageLayouts(pdf);
      const grays: Array<GrayImage | null> = [];
      for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
        onProgress?.(pageNum, pdf.numPages);
        try {
          const page = await pdf.getPage(pageNum);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: ANALYSIS_LONG_EDGE / Math.max(base.width, base.height) });
          const canvas = createEl("canvas");
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          if (!ctx) {
            grays.push(null);
            continue;
          }
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport }).promise;
          const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
          grays.push(rgbaToGray(pixels.data, canvas.width, canvas.height));
          canvas.width = 0;
          canvas.height = 0;
        } catch (e) {
          console.warn(`[Alt2Obs] analysis render failed for page ${pageNum}:`, e);
          grays.push(null);
        }
      }
      return { layouts, grays };
    } finally {
      await pdf.destroy();
    }
  }

  /** Page as JPEG, long edge `longEdge` px, quality `quality` (spec 5.2). */
  async renderPageJpeg(
    pdfData: ArrayBuffer,
    pageNum: number,
    longEdge = 1024,
    quality = 0.8
  ): Promise<ImageInput | null> {
    const renderer = this.openJpegRenderer(pdfData);
    try {
      return await renderer.render(pageNum, longEdge, quality);
    } finally {
      await renderer.close();
    }
  }

  /**
   * JPEG renders of several pages from one open document: an import sends
   * an image for many slides, and opening the PDF (a copy of its bytes, a
   * parse and a worker) once per image grew with images times file size.
   * The document opens at the first render; `close` releases it.
   */
  openJpegRenderer(pdfData: ArrayBuffer): { render(pageNum: number, longEdge?: number, quality?: number): Promise<ImageInput | null>; close(): Promise<void> } {
    let opening: Promise<pdfjsLib.PDFDocumentProxy> | null = null;
    let closed = false;
    return {
      render: async (pageNum, longEdge = 1024, quality = 0.8) => {
        if (closed) return null;
        let page: pdfjsLib.PDFPageProxy | null = null;
        try {
          opening ??= pdfjsLib.getDocument({ data: pdfData.slice(0) }).promise;
          const pdf = await opening;
          page = await pdf.getPage(pageNum);
          const base = page.getViewport({ scale: 1 });
          const viewport = page.getViewport({ scale: longEdge / Math.max(base.width, base.height) });
          const canvas = createEl("canvas");
          canvas.width = Math.round(viewport.width);
          canvas.height = Math.round(viewport.height);
          const ctx = canvas.getContext("2d");
          if (!ctx) return null;
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport }).promise;
          const base64 = canvas.toDataURL("image/jpeg", quality).replace(/^data:image\/jpeg;base64,/, "");
          canvas.width = 0;
          canvas.height = 0;
          return { pageNum, mimeType: "image/jpeg", base64 };
        } catch (e) {
          console.warn(`[Alt2Obs] JPEG render failed for page ${pageNum}:`, e);
          return null;
        } finally {
          // The document stays open for the run: let this page's decoded images go now.
          page?.cleanup();
        }
      },
      close: async () => {
        closed = true;
        const pending = opening;
        opening = null;
        try {
          await (await pending)?.destroy();
        } catch {
          // never opened
        }
      },
    };
  }
}
