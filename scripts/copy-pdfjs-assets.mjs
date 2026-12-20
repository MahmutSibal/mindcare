// pdf.js'in görüntü çözücülerini (JPEG2000, JBIG2, ICC renk profili), CMap ve standart yazı tiplerini uygulamanın
// statik klasörlerine kopyalar. Bunlar olmadan taranmış PDF'ler (tarama kitapçıkları, test formları) boş sayfa
// olarak görünür. `npm install` ve `npm run build` sırasında çalışır; çıktı git'e girmez (.gitignore).
import { readFileSync, writeFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = join(root, "node_modules", "pdfjs-dist");
if (!existsSync(src)) {
  console.log("pdfjs-dist kurulu değil, kopyalama atlandı.");
  process.exit(0);
}
for (const target of ["public", join("patient", "public")]) {
  const dest = join(root, target, "pdfjs");
  mkdirSync(dest, { recursive: true });
  const shim = readFileSync(join(root, "src/lib/pdfCompatibility.js"), "utf8");
  const worker = readFileSync(join(src, "legacy/build/pdf.worker.min.mjs"), "utf8");
  writeFileSync(join(dest, "pdf.worker.compat.js"), shim + "\n" + worker);
  for (const dir of ["wasm", "cmaps", "standard_fonts", "iccs"]) {
    const from = join(src, dir);
    if (!existsSync(from)) continue;
    const to = join(root, target, "pdfjs", dir);
    mkdirSync(to, { recursive: true });
    cpSync(from, to, { recursive: true });
  }
}
console.log("pdf.js çözücü dosyaları kopyalandı.");
