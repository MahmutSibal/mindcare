import { useCallback, useEffect, useState } from "react";
import { api, type Material } from "../lib/api";
import { extensionOf, mimeFor } from "../lib/share";
import PdfPages from "./PdfPages";
import { Modal } from "./ui";

/** Materyalin içeriğini (veritabanında durur) uygulamanın içinde gösterir: görsel ve PDF. Telefonda da çalışır. */
export function canPreview(m: Material): boolean {
  const ext = extensionOf(m.file_path);
  return m.category === "image" || ext === "pdf" || mimeFor(m.file_path).startsWith("image/");
}

export default function MaterialViewer({ material, onClose }: { material: Material; onClose: () => void }) {
  const isPdf = extensionOf(material.file_path) === "pdf";
  const [image, setImage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadPdf = useCallback(async () => new Uint8Array(await api.readMaterial(material.id)), [material.id]);

  // Görsel: içeriği oku ve göster. (PDF'i PdfPages kendisi yükler.)
  useEffect(() => {
    if (isPdf) return;
    let url: string | null = null;
    let cancelled = false;
    (async () => {
      try {
        const buf = await api.readMaterial(material.id);
        if (cancelled) return;
        if (buf.byteLength === 0) {
          setError("Dosya boş (0 bayt). Orijinal dosya bozuk ya da bulutta çevrimdışı olabilir; dosyayı cihaza indirip yeniden ekleyin.");
          return;
        }
        url = URL.createObjectURL(new Blob([buf], { type: mimeFor(material.file_path) }));
        setImage(url);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [material, isPdf]);

  return (
    <Modal title={material.title} onClose={onClose} width="max-w-3xl">
      {isPdf ? (
        <div className="h-[72vh]">
          <PdfPages load={loadPdf} />
        </div>
      ) : error ? (
        <p className="text-sm text-danger">{error}</p>
      ) : image ? (
        <img src={image} alt={material.title} className="mx-auto max-h-[70vh] max-w-full rounded-lg object-contain" />
      ) : (
        <p className="py-10 text-center text-sm text-muted">Yükleniyor…</p>
      )}
    </Modal>
  );
}
