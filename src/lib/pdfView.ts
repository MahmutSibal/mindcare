import "./pdfCompatibility.js";
// PDF sayfalarını görsele çevirir (pdf.js). Terapist ve danışan aynı sayfayı aynı oranla çizer; ortak çizim
// bu görselin üzerine yapılır. pdf.js yalnızca ilk PDF açıldığında yüklenir (sayfa başlangıcı yavaşlamasın).

import type { PDFDocumentProxy } from "pdfjs-dist";

export interface PdfPageImage {
  /** Sayfanın PNG görseli (blob adresi). Kullanılmayınca `URL.revokeObjectURL` ile serbest bırakılır. */
  url: string;
  /** Genişlik / yükseklik. */
  aspect: number;
}

export interface PdfDoc {
  pages: number;
  render: (page: number) => Promise<PdfPageImage>;
  destroy: () => void;
}

const MAX_PAGES = 500;
// En/boy oranı sınırları: aşırı uzun/geniş sayfalar tuvali kullanılmaz hale getirmesin.
const MIN_ASPECT = 0.4;
const MAX_ASPECT = 2.5;

let lib: Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | null = null;
async function pdfjs() {
  if (!lib) {
    lib = (async () => {
      const m = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const worker = new URL("pdfjs/pdf.worker.compat.js", document.baseURI).href;
      m.GlobalWorkerOptions.workerSrc = worker;
      return m;
    })();
  }
  return lib;
}

/** Baytlardan PDF açar. Bozuk ya da çok büyük belgelerde hata fırlatır. */
export async function openPdf(bytes: Uint8Array): Promise<PdfDoc> {
  const m = await pdfjs();
  // Çözücüler (JPEG2000, JBIG2, ICC), CMap ve yazı tipleri uygulamayla birlikte gelir (bkz. scripts/copy-pdfjs-assets.mjs);
  // yoksa taranmış PDF'lerin sayfaları boş görünür. Adresler çalışma kolayca bulsun diye mutlaktır.
  const base = new URL("pdfjs/", document.baseURI).href;
  // pdf.js veriyi devralır; çağıranın kopyası bozulmasın diye kopya verilir.
  const task = m.getDocument({
    data: bytes.slice(),
    useSystemFonts: true,
    wasmUrl: `${base}wasm/`,
    cMapUrl: `${base}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${base}standard_fonts/`,
    iccUrl: `${base}iccs/`,
  });
  const doc: PDFDocumentProxy = await task.promise;
  if (doc.numPages > MAX_PAGES) {
    void task.destroy();
    throw new Error(`PDF çok uzun (en fazla ${MAX_PAGES} sayfa).`);
  }
  return {
    pages: doc.numPages,
    async render(n) {
      const page = await doc.getPage(Math.min(Math.max(1, n), doc.numPages));
      const base = page.getViewport({ scale: 1 });
      const aspect = Math.min(MAX_ASPECT, Math.max(MIN_ASPECT, base.width / base.height));
      // Uzun kenar: bilgisayarda ~1600 px, dokunmatik cihazda (telefon/tablet) ~1200 px. Net okunur, bellek ve işlemci makul.
      const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
      const scale = (coarse ? 1200 : 1600) / Math.max(base.width, base.height);
      const vp = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(vp.width);
      canvas.height = Math.round(vp.height);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp, canvas }).promise;
      const blob: Blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Sayfa görsele çevrilemedi"))), "image/png"));
      return { url: URL.createObjectURL(blob), aspect };
    },
    destroy: () => void task.destroy(),
  };
}
