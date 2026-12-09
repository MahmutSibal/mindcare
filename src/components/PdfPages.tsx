import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { openPdf, type PdfDoc } from "../lib/pdfView";

type T = (s: string) => string;
const same: T = (s) => s;

/** pdf.js'in İngilizce hatalarını anlaşılır Türkçe mesaja çevirir. */
function friendly(e: unknown, t: T): string {
  const m = e instanceof Error ? e.message : String(e);
  if (/empty|zero bytes/i.test(m)) {
    return t("Dosya boş (0 bayt). Orijinal dosya bozuk ya da bulutta çevrimdışı olabilir; dosyayı cihaza indirip yeniden ekleyin.");
  }
  if (/password/i.test(m)) return t("Bu PDF şifreli olduğu için gösterilemiyor.");
  if (/invalid pdf|missing pdf|unexpected server response|format error/i.test(m)) return t("PDF dosyası bozuk görünüyor.");
  return m;
}

/**
 * PDF'i sayfa sayfa gösterir. Altta ileri/geri düğmeleri ve sürüklenebilir sayfa çubuğu vardır; ok tuşlarıyla da gezilir.
 * Yüksekliği kaplayan bir kapsayıcı içinde kullanılmalıdır. `load`, kararlı (useCallback) olmalıdır.
 */
export default function PdfPages({ load, t = same, dark = false }: { load: () => Promise<Uint8Array>; t?: T; dark?: boolean }) {
  const [doc, setDoc] = useState<PdfDoc | null>(null);
  const [page, setPage] = useState(1);
  const [img, setImg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const imgRef = useRef<string | null>(null);

  useEffect(() => {
    let pdf: PdfDoc | null = null;
    let cancelled = false;
    (async () => {
      try {
        const bytes = await load();
        if (cancelled) return;
        if (bytes.byteLength === 0) throw new Error("The PDF file is empty");
        pdf = await openPdf(bytes);
        if (cancelled) {
          pdf.destroy();
          return;
        }
        setDoc(pdf);
        setPage(1);
      } catch (e) {
        if (!cancelled) setError(friendly(e, t));
      }
    })();
    return () => {
      cancelled = true;
      pdf?.destroy();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  // Sayfa çubuğu sürüklenirken art arda istek yağmasın: kısa bir bekleme sonrası çizilir; eski görüntü yeni gelene kadar durur.
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      doc
        .render(page)
        .then((p) => {
          if (cancelled) {
            URL.revokeObjectURL(p.url);
            return;
          }
          if (imgRef.current) URL.revokeObjectURL(imgRef.current);
          imgRef.current = p.url;
          setImg(p.url);
        })
        .catch((e) => !cancelled && setError(friendly(e, t)));
    }, 90);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc, page]);

  // Bileşen kapanırken son görüntüyü serbest bırak.
  useEffect(() => () => {
    if (imgRef.current) URL.revokeObjectURL(imgRef.current);
  }, []);

  if (error) return <p className={dark ? "p-4 text-sm text-red-300" : "p-2 text-sm text-danger"}>{error}</p>;
  if (!doc) return <p className={dark ? "p-6 text-center text-sm text-white/70" : "py-10 text-center text-sm text-muted"}>{t("Yükleniyor…")}</p>;

  const total = doc.pages;
  const go = (n: number) => setPage(Math.min(total, Math.max(1, n)));
  const label = dark ? "text-white/80" : "text-muted";
  const btn = dark ? "text-white/80 hover:bg-white/10" : "text-muted hover:bg-card hover:text-ink";

  return (
    <div
      className="flex h-full min-h-0 flex-col outline-none"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight" || e.key === "PageDown") go(page + 1);
        else if (e.key === "ArrowLeft" || e.key === "PageUp") go(page - 1);
      }}
    >
      <div className="flex min-h-0 flex-1 items-center justify-center">
        {img ? (
          <img src={img} alt={`${page}. ${t("Sayfa")}`} className="max-h-full max-w-full rounded-lg border border-line bg-white object-contain" draggable={false} />
        ) : (
          <p className={`text-sm ${label}`}>{t("Sayfa hazırlanıyor…")}</p>
        )}
      </div>
      {total > 1 && (
        <div className="mt-3 flex shrink-0 items-center gap-2">
          <button onClick={() => go(page - 1)} disabled={page <= 1} aria-label={t("Önceki sayfa")} className={`rounded-lg p-2 disabled:opacity-30 ${btn}`}>
            <ChevronLeft size={20} />
          </button>
          <input
            type="range"
            min={1}
            max={total}
            step={1}
            value={page}
            onChange={(e) => go(Number(e.target.value))}
            aria-label={t("Sayfa")}
            className="h-2 min-w-0 flex-1 cursor-pointer accent-[var(--color-accent)]"
          />
          <button onClick={() => go(page + 1)} disabled={page >= total} aria-label={t("Sonraki sayfa")} className={`rounded-lg p-2 disabled:opacity-30 ${btn}`}>
            <ChevronRight size={20} />
          </button>
          <span className={`min-w-[5rem] text-right text-sm tabular-nums ${label}`}>{t("Sayfa")} {page} / {total}</span>
        </div>
      )}
    </div>
  );
}
