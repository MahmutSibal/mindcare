import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Folder } from "lucide-react";

/** Başlığı olmayanlar bu adla en altta toplanır. */
export const NO_TOPIC = "Başlıksız";

/** Kayıtlarda geçen konu başlıkları (benzersiz, alfabetik); öneri listesi için. */
export function topicsOf(items: { topic: string | null }[]): string[] {
  return [...new Set(items.map((i) => i.topic).filter((t): t is string => !!t))].sort((a, b) => a.localeCompare(b, "tr"));
}

/**
 * Kayıtları konu başlıkları altında toplar: başlığa tıklayınca içindekiler açılıp kapanır. Hiçbir kayıtta başlık yoksa
 * düz liste gösterilir (başlık özelliği kullanılmıyorsa arayüz değişmez).
 */
export default function TopicSections<T extends { topic: string | null }>({ items, renderItems }: {
  items: T[];
  renderItems: (items: T[]) => ReactNode;
}) {
  const [closed, setClosed] = useState<Set<string>>(new Set());
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const key = it.topic ?? "";
    groups.set(key, [...(groups.get(key) ?? []), it]);
  }
  if (groups.size === 1 && groups.has("")) return <>{renderItems(items)}</>;

  const keys = [...groups.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, "tr")));
  const toggle = (k: string) =>
    setClosed((s) => {
      const n = new Set(s);
      if (n.has(k)) n.delete(k);
      else n.add(k);
      return n;
    });

  return (
    <div className="space-y-4">
      {keys.map((k) => {
        const list = groups.get(k)!;
        const open = !closed.has(k);
        return (
          <section key={k || "_"}>
            <button
              onClick={() => toggle(k)}
              aria-expanded={open}
              className="mb-2 flex w-full items-center gap-2 rounded-lg px-1 py-1 text-left text-sm font-medium text-accent-strong hover:bg-card"
            >
              {open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              <Folder size={16} />
              <span className="min-w-0 flex-1 truncate">{k || NO_TOPIC}</span>
              <span className="rounded-full bg-card px-2 text-xs font-normal text-muted">{list.length}</span>
            </button>
            {open && renderItems(list)}
          </section>
        );
      })}
    </div>
  );
}
