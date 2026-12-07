import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { api, type Material } from "../lib/api";
import { extensionOf, mimeFor } from "../lib/share";
import { openPdf, type PdfDoc } from "../lib/pdfView";
import { Button, Modal } from "./ui";

/** Materyalin içeriğini (veritabanında durur) uygulamanın içinde gösterir: görsel ve PDF. Telefonda da çalışır. */
export function canPreview(m: Material): boolean {
  const ext = extensionOf(m.file_path);
  return m.category === "image" || ext === "pdf" || mimeFor(m.file_path).startsWith("image/");
}

export default function MaterialViewer({ material, onClose }: { material: Material; onClose: () => void }) {
  const [image, setImage] = useState<string | null>(null);
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [page, setPage] = useState(1);
  const [pageImg, setPageImg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // İçeriği yükle.
  useEffect(() => {
    let url: string | null = null;
    let pdf: PdfDoc | null = null;
    let cancelled = false;
    (async () => {
      try {
        const buf = await api.readMaterial(material.id);
        if (cancelled) return;
        if (extensionOf(material.file_path) === "pdf") {
          pdf = await openPdf(new Uint8Array(buf));
          if (!cancelled) setDoc(pdf);
          else pdf.destroy();
        } else {
          url = URL.createObjectURL(new Blob([buf], { type: mimeFor(material.file_path) }));
          setImage(url);
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
      pdf?.destroy();
    };
  }, [material]);

  // PDF: seçili sayfayı görsele çevir.
  useEffect(() => {
    if (!doc) return;
    let url: string | null = null;
    let cancelled = false;
    doc
      .render(page)
      .then((p) => {
        if (cancelled) {
          URL.revokeObjectURL(p.url);
          return;
        }
        url = p.url;
        setPageImg(p.url);
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [doc, page]);

  return (
    <Modal title={material.title} onClose={onClose} width="max-w-3xl">
      {error ? (
        <p className="text-sm text-danger">Dosya gösterilemedi: {error}</p>
      ) : image ? (
        <img src={image} alt={material.title} className="mx-auto max-h-[70vh] max-w-full rounded-lg object-contain" />
      ) : doc ? (
        <div>
          {pageImg ? (
            <img src={pageImg} alt={`${material.title} ${page}. sayfa`} className="mx-auto max-h-[68vh] max-w-full rounded-lg border border-line bg-white object-contain" />
          ) : (
            <p className="py-10 text-center text-sm text-muted">Sayfa hazırlanıyor…</p>
          )}
          {doc.pages > 1 && (
            <div className="mt-3 flex items-center justify-center gap-3">
              <Button variant="subtle" onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1} aria-label="Önceki sayfa"><ChevronLeft size={16} /></Button>
              <span className="text-sm text-muted">Sayfa {page} / {doc.pages}</span>
              <Button variant="subtle" onClick={() => setPage((p) => Math.min(doc.pages, p + 1))} disabled={page >= doc.pages} aria-label="Sonraki sayfa"><ChevronRight size={16} /></Button>
            </div>
          )}
        </div>
      ) : (
        <p className="py-10 text-center text-sm text-muted">Yükleniyor…</p>
      )}
    </Modal>
  );
}
