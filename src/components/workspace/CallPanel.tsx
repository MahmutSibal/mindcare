import { usePlayback, useInputRecovery } from "../../lib/useMediaRecovery";
import { useEffect, useRef, useState } from "react";
import {
  Check, Copy, Info, Lock, MessageCircle, Mic, MicOff, MonitorUp, MoreVertical, PhoneOff, RefreshCw, ShieldAlert, Signal, Video, VideoOff, Wifi,
  WifiOff, Waves, SlidersHorizontal,
} from "lucide-react";
import type { Patient } from "../../lib/api";
import { applySink, audioProcessing, type CallStats, type VideoStats } from "../../lib/rtc";
import DevicePanel from "../DevicePanel";
import { initials } from "../../lib/format";
import { useActiveSession } from "../../lib/session";
import { Avatar, Button, cx, Modal } from "../ui";
import QualityPicker from "../QualityPicker";
import type { CallApi } from "./useCall";
import { copyText } from "../../lib/clipboard";
import { isTouchDevice } from "../../lib/useIsMobile";
import { shareViaWhatsApp } from "../../lib/shareLink";

function VideoEl({ stream, muted, mirrored, className, sinkId }: {
  stream: MediaStream | null;
  /** Sesin çalınacağı hoparlör (boşsa sistem varsayılanı). */
  sinkId?: string;
  muted?: boolean;
  mirrored?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  useEffect(() => {
    applySink(ref.current, sinkId ?? "");
  }, [sinkId, stream]);
  const resume = usePlayback(ref, stream, muted);
  return (
    <>
    {resume && <button className="absolute inset-x-4 top-12 z-40 rounded bg-white p-3 text-black" onClick={resume}>Sesi ve görüntüyü başlat</button>}
    <video
      ref={ref}
      autoPlay
      playsInline
      muted={muted}
      className={cx("h-full w-full object-cover", mirrored && "-scale-x-100", className)}
    />
    </>
  );
}

/**
 * Mikrofon seviyesi: konuşurken çubuk hareket eder. Mikrofon açıkken bir süre hiç ses
 * gelmezse uyarır (yanlış giriş cihazı, Windows gizlilik izni, bozuk kulaklık...).
 */
function MicLevel({ stream, on }: { stream: MediaStream | null; on: boolean }) {
  const bar = useRef<HTMLDivElement>(null);
  const [silent, setSilent] = useState(false);
  useEffect(() => {
    setSilent(false);
    const track = stream?.getAudioTracks()[0];
    if (!stream || !track || !on) return;
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    an.fftSize = 512;
    ctx.createMediaStreamSource(new MediaStream([track])).connect(an);
    const buf = new Uint8Array(an.fftSize);
    let heard = false;
    const started = performance.now();
    const timer = setInterval(() => {
      an.getByteTimeDomainData(buf);
      let peak = 0;
      for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
      const level = Math.min(1, peak / 64);
      if (peak > 3) heard = true;
      if (bar.current) bar.current.style.width = `${Math.round(level * 100)}%`;
      if (!heard && performance.now() - started > 8000) setSilent(true);
      else if (heard) setSilent(false);
    }, 100);
    return () => {
      clearInterval(timer);
      void ctx.close();
    };
  }, [stream, on]);
  if (!stream?.getAudioTracks().length) return null;
  return (
    <div className="absolute bottom-4 left-4 w-40 rounded-lg bg-black/60 px-2 py-1.5 text-[11px] text-white">
      <div className="flex items-center gap-1.5">
        <Mic size={12} className={on ? "" : "opacity-40"} />
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-white/20">
          <div ref={bar} className="h-full bg-ok transition-[width] duration-100" style={{ width: 0 }} />
        </div>
      </div>
      {silent && <p className="mt-1 leading-snug text-warn">Mikrofondan ses gelmiyor. Windows'ta giriş cihazını ve mikrofon iznini kontrol edin.</p>}
    </div>
  );
}

export default function CallPanel({ call, patient }: { call: CallApi; patient: Patient | null }) {
  const active = useActiveSession();
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [settings, setSettings] = useState(false);
  const [devices, setDevices] = useState(false);
  const [busy, setBusy] = useState(false);

  const recover = useInputRecovery(call.local, call.micOn, call.camOn, call.switchInput);
  const begin = async (audioOnly = false) => {
    if (!patient) return;
    setBusy(true);
    try {
      if (!active.session) await active.start(patient.id);
      else if (active.session.patient_id !== patient.id) return;
      await call.start(audioOnly);
    } finally {
      setBusy(false);
    }
  };

  const end = async (finishSession: boolean) => {
    setConfirmEnd(false);
    await call.hangup();
    if (finishSession) await active.finish();
  };

  const otherPatientInSession = active.session && patient && active.session.patient_id !== patient.id;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 rounded-xl border border-line bg-panel p-2.5">
      <ConnectionStatusHeader call={call} />
      {recover && <button className="bg-warn p-2 text-black" onClick={recover}>Cihaz kesintisi · Ses ve görüntüyü geri yükle</button>}
      {call.remote && call.error && <button className="text-danger" onClick={call.clearError}>{call.error} ×</button>}

      {/* VideoGrid */}
      <div className="relative min-h-0 flex-1 overflow-hidden rounded-xl bg-bg">
        {call.remote ? (
          <VideoEl stream={call.remote} sinkId={call.outputId} />
        ) : (
          <div className="flex h-full flex-col items-center justify-center gap-4 p-6 text-center">
            {patient && <Avatar text={initials(patient.full_name)} size={96} />}
            {call.state === "idle" || call.state === "ended" || call.state === "failed" ? (
              <>
                <p className="max-w-sm text-sm text-muted">
                  {otherPatientInSession
                    ? `${active.session!.patient_name} ile bir seans sürüyor. Önce o seansı bitirin.`
                    : "Görüntülü görüşme için bir davet bağlantısı oluşturun. Danışan bağlantıya tarayıcıdan katılır, uygulama kurması gerekmez."}
                </p>
                <Button onClick={() => void begin()} disabled={!patient || busy || !!otherPatientInSession}>
                  <Video size={16} /> {busy ? "Hazırlanıyor…" : "Görüntülü Görüşme Başlat"}
                </Button>
                <Button variant="subtle" onClick={() => void begin(true)} disabled={!patient || busy || !!otherPatientInSession}>Yalnız sesle başlat</Button>
              </>
            ) : (
              <WaitingForPatient call={call} name={patient?.full_name ?? ""} />
            )}
            {call.error && (
              <p className="max-w-md rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">{call.error}</p>
            )}
            {call.turnWarning && (
              <p className="max-w-md rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn">{call.turnWarning}</p>
            )}
          </div>
        )}

        {/* Tüm ekran paylaşılıyorsa notlar ve diğer danışan bilgileri de görünebilir. */}
        {call.screen && (call.screen.getVideoTracks()[0]?.getSettings() as { displaySurface?: string }).displaySurface === "monitor" && (
          <div className="absolute inset-x-3 top-3 z-10 flex items-start gap-2 rounded-lg border border-warn/40 bg-black/75 px-3 py-2 text-xs leading-relaxed text-warn">
            <ShieldAlert size={15} className="mt-0.5 shrink-0" />
            <span>
              <b>Tüm ekranınız paylaşılıyor.</b> Seans notları, danışan listesi ve bildirimler danışana görünebilir.
              Paylaşımı durdurup yalnızca göstermek istediğiniz <b>pencereyi</b> seçmeniz önerilir.
            </span>
          </div>
        )}

        {!isTouchDevice() && <MicLevel key={call.inputVersion} stream={call.local} on={call.micOn} />}

        {/* Terapist önizlemesi */}
        {call.local && (
          <div className="absolute bottom-4 right-4 aspect-[4/3] w-[clamp(140px,22%,210px)] overflow-hidden rounded-lg border border-line bg-card shadow-xl">
            {call.camOn && call.local.getVideoTracks().length ? (
              <VideoEl stream={call.local} muted mirrored />
            ) : (
              <div className="flex h-full items-center justify-center text-faint"><VideoOff size={26} /></div>
            )}
            {!call.micOn && (
              <span className="absolute left-2 top-2 rounded-full bg-danger p-1 text-white"><MicOff size={12} /></span>
            )}
          </div>
        )}
      </div>

      {/* CallControlsBar */}
      <div className="flex shrink-0 items-center justify-center gap-4">
        <Control on={call.micOn} onClick={call.toggleMic} icon={call.micOn ? Mic : MicOff} label={call.micOn ? "Mikrofon Açık" : "Mikrofon Kapalı"} />
        <Control on={call.camOn} onClick={call.toggleCam} icon={call.camOn ? Video : VideoOff} label={call.camOn ? "Kamera Açık" : "Kamera Kapalı"} />
        <Control
          on={!call.screen}
          onClick={call.shareScreen}
          icon={MonitorUp}
          label={call.screen ? "Paylaşılıyor" : "Ekran Paylaş"}
          disabled={!call.inCall}
          highlight={!!call.screen}
        />
        <button
          onClick={() => setDevices(true)}
          title="Ses ve görüntü cihazları"
          aria-label="Ses ve görüntü cihazları"
          className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-card text-ink hover:bg-line"
        >
          <SlidersHorizontal size={17} />
        </button>
        <button
          onClick={() => setSettings(true)}
          title="Görüşme ayarları"
          aria-label="Görüşme ayarları"
          className="flex h-10 w-10 items-center justify-center rounded-full border border-line bg-card text-ink hover:bg-line"
        >
          <MoreVertical size={17} />
        </button>
        <span className="h-8 w-px bg-line" />
        <button
          onClick={() => setConfirmEnd(true)}
          disabled={!call.inCall && !active.session}
          className="flex h-10 items-center gap-2 rounded-full bg-danger px-4 text-sm font-medium text-white hover:bg-danger/85 disabled:opacity-40"
          title="Görüşmeyi sonlandır"
        >
          <PhoneOff size={17} /> Bitir
        </button>
      </div>

      {devices && (
        <DevicePanel
          local={call.local}
          version={call.inputVersion}
          outputId={call.outputId}
          onPickInput={call.switchInput}
          onPickOutput={call.setOutputId}
          onClose={() => setDevices(false)}
        />
      )}

      {settings && (
        <Modal title="Görüşme ayarları" onClose={() => setSettings(false)}>
          <QualityPicker value={call.quality} onChange={call.setQuality} />
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Bu ayar yalnızca sizin kameranızdan danışana giden görüntüyü etkiler; ekran paylaşımı her zaman net gönderilir.
            Danışan kendi kalitesini kendi ekranındaki ayarlar menüsünden seçer.
          </p>
          <div className="mt-4">
            <MicProcessing stream={call.local} />
          </div>
        </Modal>
      )}

      {confirmEnd && (
        <Modal title="Görüşmeyi sonlandır" onClose={() => setConfirmEnd(false)}>
          <p className="text-sm text-muted">Bağlantı kapatılacak ve davet bağlantısı geçersiz olacak.</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="ghost" onClick={() => setConfirmEnd(false)}>Vazgeç</Button>
            {call.inCall && <Button variant="subtle" onClick={() => end(false)}>Yalnızca görüşmeyi kapat</Button>}
            {active.session && <Button variant="danger" onClick={() => end(true)}>Seansı da bitir</Button>}
          </div>
        </Modal>
      )}
    </div>
  );
}

function Control({ on, onClick, icon: Icon, label, disabled, highlight }: {
  on: boolean;
  onClick: () => void;
  icon: typeof Mic;
  label: string;
  disabled?: boolean;
  highlight?: boolean;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      className={cx(
        "flex h-10 items-center gap-2 rounded-full border px-3.5 text-[13px] transition-colors disabled:opacity-40",
        highlight ? "border-accent bg-accent-soft text-accent" : on ? "border-line bg-card text-ink hover:bg-line" : "border-danger/50 bg-danger/15 text-danger",
      )}
    >
      <Icon size={17} />
      <span className="hidden whitespace-nowrap min-[1440px]:inline">{label}</span>
    </button>
  );
}

// ───────────────────────────── Bağlantı durumu ─────────────────────────────

/** Tarayıcı giden görüntü kalitesini kısıyorsa nedeni; kısmıyorsa boş. */
function limitationText(reason: string | null | undefined): string | null {
  if (reason === "bandwidth") return "Görüntü kısıldı: bağlantı hızı yetersiz";
  if (reason === "cpu") return "Görüntü kısıldı: bilgisayar yetişemiyor";
  return null;
}

/** Mikrofonda etkin ses işleme: gürültü bastırma ve (destekleniyorsa) ses yalıtımı. */
function MicProcessing({ stream }: { stream: MediaStream | null }) {
  const a = audioProcessing(stream);
  if (!a) return null;
  const on = (v: boolean) => (v ? "açık" : "kapalı");
  return (
    <p className="mb-4 rounded-lg bg-card/60 px-3 py-2 text-xs text-muted">
      Mikrofon: gürültü bastırma {on(a.noiseSuppression)} • yankı önleme {on(a.echoCancellation)} • ses yalıtımı{" "}
      {a.voiceIsolation ? "açık" : "bu cihazda desteklenmiyor"}. Klavye sesi için kulaklıklı mikrofon en iyi sonucu verir.
    </p>
  );
}

function QualityTable({ s }: { s: CallStats }) {
  const res = (v?: VideoStats) => (v?.width && v.height ? `${v.width}×${v.height}` : "—");
  const num = (n: number | null | undefined, unit: string) => (n != null ? `${n} ${unit}` : "—");
  const rows: [string, string, string][] = [
    ["Çözünürlük", res(s.outgoing), res(s.incoming)],
    ["Kare hızı", num(s.outgoing?.fps, "fps"), num(s.incoming?.fps, "fps")],
    ["Bit hızı", num(s.outgoing?.kbps, "kbps"), num(s.incoming?.kbps, "kbps")],
    ["Tampon gecikmesi", "—", `görüntü ${num(s.incoming?.bufferMs, "ms")} • ses ${num(s.audioBufferMs, "ms")}`],
    ["Atlanan kare", "—", s.incoming?.dropped != null ? String(s.incoming.dropped) : "—"],
  ];
  return (
    <div className="mb-5">
      <table className="w-full text-sm">
        <thead className="text-left text-xs text-faint">
          <tr><th className="pb-2 font-normal">Görüntü</th><th className="pb-2 font-normal">Giden (siz)</th><th className="pb-2 font-normal">Gelen (danışan)</th></tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map(([k, a, b]) => (
            <tr key={k}><td className="py-1.5 text-muted">{k}</td><td className="py-1.5 tabular-nums">{a}</td><td className="py-1.5 tabular-nums">{b}</td></tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-xs text-muted">
        Yol: {s.route === "turn" ? "TURN aktarması" : s.route === "p2p" ? "doğrudan (P2P)" : "—"} • Tahmini giden bant:{" "}
        {num(s.availableKbps, "kbps")} • Kodek: {s.outgoing?.codec ?? "—"} • Kısıtlama:{" "}
        {s.outgoing?.limitation === "none" ? "yok" : limitationText(s.outgoing?.limitation) ?? (s.outgoing?.limitation || "—")}
      </p>
    </div>
  );
}

function ConnectionStatusHeader({ call }: { call: CallApi }) {
  const [info, setInfo] = useState(false);
  const st = call.state;
  const s = call.stats;
  const label: Record<string, string> = {
    idle: "Görüşme yok",
    waiting: "Danışan bekleniyor",
    connecting: "Bağlanıyor…",
    connected: s?.route === "turn" ? "TURN Üzerinden Bağlı" : "P2P Bağlantı Aktif",
    reconnecting: "Yeniden bağlanıyor…",
    ended: "Görüşme bitti",
    failed: "Bağlantı kurulamadı",
  };
  const tone = st === "connected" ? "ok" : st === "failed" ? "bad" : st === "idle" || st === "ended" ? "idle" : "warn";
  const quality = s?.rttMs == null ? 0 : s.rttMs < 80 ? 4 : s.rttMs < 150 ? 3 : s.rttMs < 300 ? 2 : 1;

  return (
    <div className="flex items-center gap-2 text-[13px]">
      <span
        className={cx(
          "flex items-center gap-2 rounded-lg border px-3 py-1.5 font-medium",
          tone === "ok" && "border-ok/40 bg-ok/10 text-ok",
          tone === "warn" && "border-warn/40 bg-warn/10 text-warn",
          tone === "bad" && "border-danger/40 bg-danger/10 text-danger",
          tone === "idle" && "border-line bg-card text-muted",
        )}
      >
        {tone === "idle" || tone === "bad" ? <WifiOff size={14} /> : <Wifi size={14} />}
        {label[st]}
      </span>
      {st === "connected" && (
        <>
          <span className="flex items-center gap-1.5 text-muted" title="Ses ve görüntü uçtan uca şifreli"><Lock size={13} /> Şifreli</span>
          <span className="flex items-center gap-1.5 text-muted" title="Gecikme">
            <Signal size={14} className={quality >= 3 ? "text-ok" : quality === 2 ? "text-warn" : "text-danger"} />
            {s?.rttMs != null ? `${s.rttMs} ms` : "—"}
          </span>
          <span className="flex items-center gap-1.5 text-muted" title="Paket kaybı">
            <Waves size={14} />
            %{s?.packetLossPct != null ? s.packetLossPct.toFixed(1).replace(".", ",") : "—"}
          </span>
          {limitationText(s?.outgoing?.limitation) && (
            <button onClick={() => setInfo(true)} className="rounded-lg border border-warn/40 bg-warn/10 px-2 py-1 text-xs text-warn" title="Ayrıntılar">
              {limitationText(s?.outgoing?.limitation)}
            </button>
          )}
        </>
      )}
      <button onClick={() => setInfo(true)} className="ml-auto rounded-full p-1 text-muted hover:bg-card hover:text-ink" title="Bağlantı bilgisi">
        <Info size={18} />
      </button>
      {info && (
        <Modal title="Bağlantı ve gizlilik" onClose={() => setInfo(false)}>
          {st === "connected" && s && <QualityTable s={s} />}
          <MicProcessing stream={call.local} />
          <ul className="space-y-3 text-sm text-muted">
            <li>Ses ve görüntü WebRTC ile DTLS-SRTP şifrelenerek aktarılır.</li>
            <li>Uygun ağlarda medya doğrudan iki cihaz arasında (P2P) akar. Doğrudan bağlantı kurulamazsa TURN sunucusu paketleri iletir; şifreli içeriği okuyamaz.</li>
            <li>Supabase yalnızca bağlantı kurulumu (SDP/ICE) için kullanılır. Danışan adı, notlar ve seans kayıtları sunucuya gönderilmez.</li>
            <li>Davet bağlantıları süreli ve tek kullanımlıktır; görüşme sonlandırıldığında kanal kapanır.</li>
          </ul>
        </Modal>
      )}
    </div>
  );
}

function WaitingForPatient({ call, name }: { call: CallApi; name: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);
  if (!call.invite || call.renewing) return <p className="text-sm text-muted">Hazırlanıyor…</p>;
  const copy = async () => {
    const ok = await copyText(call.invite!.link);
    setCopyFailed(!ok);
    setCopied(ok);
    setTimeout(() => setCopied(false), 2000);
  };
  const exp = call.invite.expiresAt.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  const minutesLeft = Math.ceil((call.invite.expiresAt.getTime() - now) / 60_000);
  const expired = minutesLeft <= 0 && call.state === "waiting";
  return (
    <div className="w-full max-w-lg space-y-3">
      <p className="text-sm text-muted">
        {call.state === "connecting" ? "Danışan katıldı, bağlantı kuruluyor…" : `${name} bekleniyor. Davet bağlantısını danışanla güvenli bir kanaldan paylaşın.`}
      </p>
      <div className="flex items-center gap-2 rounded-lg border border-line bg-card p-2">
        <code className="min-w-0 flex-1 select-all truncate text-left text-xs text-muted">{call.invite.link}</code>
        <Button variant="subtle" className="px-2.5 py-1.5 text-xs" onClick={copy}>
          {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? "Kopyalandı" : "Kopyala"}
        </Button>
        <Button variant="subtle" className="px-2.5 py-1.5 text-xs" onClick={() => void shareViaWhatsApp(inviteMessage(name, call.invite!.link)).catch(() => setCopyFailed(true))}>
          <MessageCircle size={14} /> WhatsApp
        </Button>
      </div>
      {copyFailed && (
        <p className="rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn">
          Kopyalanamadı. Bağlantıya dokunup basılı tutarak seçebilir ya da WhatsApp düğmesiyle gönderebilirsiniz.
        </p>
      )}
      {expired ? (
        <p className="rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn">
          Bu bağlantının süresi doldu; danışan artık bununla katılamaz. Yeni bir bağlantı oluşturup gönderin.
        </p>
      ) : (
        <p className="text-xs text-faint">
          Tek kullanımlık • {exp}'e kadar geçerli{call.state === "waiting" && minutesLeft <= 10 ? ` (${minutesLeft} dk kaldı)` : ""}
        </p>
      )}
      {call.state === "waiting" && (
        <Button variant={expired ? "primary" : "ghost"} className="px-3 py-1.5 text-xs" onClick={call.renewInvite}>
          <RefreshCw size={14} /> Yeni bağlantı oluştur
        </Button>
      )}
    </div>
  );
}

/** Danışana gönderilecek davet mesajı. */
function inviteMessage(name: string, link: string): string {
  return `Merhaba${name ? ` ${name.split(" ")[0]}` : ""}, görüşmemize bu bağlantıdan katılabilirsiniz (tek kullanımlıktır, başkasıyla paylaşmayın):\n${link}`;
}
