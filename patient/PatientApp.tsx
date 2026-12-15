import { usePlayback, useInputRecovery } from "../src/lib/useMediaRecovery";
// Danışan web istemcisi: davet bağlantısıyla tarayıcıdan görüşmeye katılım.
// Terapistin yerel veritabanına hiçbir erişimi yoktur; yalnızca görüşme medyası
// ve terapistin paylaştığı kısa bildirimler alınır.

import { useCallback, useEffect, useRef, useState } from "react";
import {
  FileSignature, FileText, Lock, Maximize2, Mic, MicOff, MoreVertical, Pencil, Pause, PhoneOff, Play, Smartphone, SwitchCamera,
  SlidersHorizontal, Video, VideoOff,
} from "lucide-react";
import { applySink, commitInput, Call, type CallState, type CallStats, type ChannelMessage, getLocalMedia, joinRoom, type JoinResult, openInputTrack } from "../src/lib/rtc";
import DevicePanel from "../src/components/DevicePanel";
import { openPdf, type PdfDoc } from "../src/lib/pdfView";
import { Button, cx } from "../src/components/ui";
import TestForm from "./TestForm";
import HomeworkView, { type HomeworkMessage } from "./HomeworkView";
import MaterialView, { type MediaReport, useIncomingMaterial } from "./MaterialView";
import QualityPicker from "../src/components/QualityPicker";
import { UploadSection, useUpload } from "./Upload";
import BoardOverlay from "./BoardOverlay";
import { useBoard } from "../src/lib/useBoard";
import type { QualityPreset } from "../src/lib/rtc";
import WaitingRoom from "./WaitingRoom";
import { BRAND_NAME } from "../src/lib/brand";
import { useBackClose, useBackGuard } from "../src/lib/backStack";
import BrandMark from "../src/components/BrandMark";
import ConnectionTest from "./ConnectionTest";
import { LangSwitch, t, useLang } from "./i18n";
import AppointmentRequest from "./AppointmentRequest";
import RecordingNotice from "./RecordingNotice";

type Phase = "invalid" | "consent" | "joining" | "rejected" | "call" | "left";

// Anahtar adres çubuğundan silinir; sayfa yenilenirse aynı sekmede tekrar katılabilmek için
// yalnızca bu sekmeye ait sessionStorage'da tutulur (sekme kapanınca silinir).
function readInvite(): { room: string; token: string } | null {
  const p = new URLSearchParams(window.location.hash.slice(1));
  let room = p.get("r");
  let token = p.get("t");
  if (!room || !token) {
    try {
      const saved = JSON.parse(sessionStorage.getItem("mindcare-invite") ?? "null");
      room = saved?.room ?? null;
      token = saved?.token ?? null;
    } catch {
      /* depolama yok */
    }
  }
  if (!room || !token || !/^[A-Za-z0-9_-]{22,64}$/.test(room)) return null;
  try {
    sessionStorage.setItem("mindcare-invite", JSON.stringify({ room, token }));
  } catch {
    /* depolama yok */
  }
  return { room, token };
}

const REJECT_TEXT: Partial<Record<JoinResult, string>> = {
  not_found: "Bu davet bağlantısı geçersiz.",
  expired: "Bu davet bağlantısının süresi dolmuş. Terapistinizden yeni bir bağlantı isteyin.",
  used: "Bu davet bağlantısı başka bir cihazda kullanıldı. Davetler tek kullanımlıktır.",
  ended: "Bu görüşme sona erdi.",
  host: "Bu bağlantı terapist hesabıyla açılmış. Lütfen danışan cihazından açın.",
};

function VideoEl({ stream, muted, mirrored, fit = "cover", videoRef, onClick }: {
  stream: MediaStream | null;
  muted?: boolean;
  mirrored?: boolean;
  /** "contain": kırpmadan sığdır (ekran paylaşımı), "cover": ekranı doldur (kamera). */
  fit?: "cover" | "contain";
  videoRef?: React.RefObject<HTMLVideoElement | null>;
  onClick?: () => void;
}) {
  const own = useRef<HTMLVideoElement>(null);
  const ref = videoRef ?? own;
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream, ref]);
  const resume = usePlayback(ref, stream, muted);
  return (
    <>
    {resume && <button className="absolute inset-x-4 top-12 z-40 rounded bg-white p-3 text-black" onClick={resume}>Sesi ve görüntüyü başlat</button>}
    <video
      ref={ref}
      autoPlay
      playsInline
      muted={muted}
      onClick={onClick}
      className={cx("h-full w-full", fit === "contain" ? "object-contain" : "object-cover", mirrored && "-scale-x-100")}
    />
    </>
  );
}

/** Ekran dikey mi; paylaşılan yatay ekranı büyütmek için telefonu yan çevirme ipucu. */
function usePortrait(): boolean {
  const q = () => window.matchMedia?.("(orientation: portrait)").matches ?? false;
  const [portrait, setPortrait] = useState(q);
  useEffect(() => {
    const m = window.matchMedia?.("(orientation: portrait)");
    if (!m) return;
    const on = () => setPortrait(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return portrait;
}

/** Paylaşılan ekranı tam ekran açar. iPhone'da sistemin video oynatıcısı (yakınlaştırma destekli). */
async function enterFullscreen(video: HTMLVideoElement | null, container: HTMLElement | null) {
  const v = video as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
  try {
    if (container?.requestFullscreen) {
      await container.requestFullscreen();
      await (screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> }).lock?.("landscape").catch(() => {});
    } else {
      v?.webkitEnterFullscreen?.();
    }
  } catch {
    v?.webkitEnterFullscreen?.();
  }
}

export default function PatientApp() {
  useLang();
  const invite = useRef(readInvite()).current;
  const [phase, setPhase] = useState<Phase>(invite ? "consent" : "invalid");
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [remote, setRemote] = useState<MediaStream | null>(null);
  const [state, setState] = useState<CallState>("idle");
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [notice, setNotice] = useState<ChannelMessage | null>(null);
  const [stats, setStats] = useState<CallStats | null>(null);
  // Çevrim içi görüşme onamı: işaretlenmeden katılınamaz; bağlanınca terapiste bildirilir.
  const [consented, setConsented] = useState(false);
  const [testOpen, setTestOpen] = useState(false);
  // Terapist ekran/video paylaşıyorsa görüntü sığdırılır; danışan dokunarak değiştirebilir.
  const [contentShare, setContentShare] = useState(false);
  // Terapistin paylaştığı yerel video: duraklatıldı mı (yalnızca video paylaşımında terapistten gelir).
  const [videoCtl, setVideoCtl] = useState<{ paused: boolean } | null>(null);
  const videoCtlRef = useRef(false);
  videoCtlRef.current = videoCtl !== null;
  const [fitOverride, setFitOverride] = useState<"cover" | "contain" | null>(null);
  const portrait = usePortrait();
  const remoteVideo = useRef<HTMLVideoElement>(null);
  // Danışan tarayıcının/tam ekran oynatıcının kendi düğmesiyle görüntüyü duraklatırsa: terapistin videosu da dursun,
  // yerel oynatıcı ise hemen canlı kalsın (yoksa paylaşım bitince bile donmuş kalır).
  useEffect(() => {
    const el = remoteVideo.current;
    if (!el) return;
    const onPause = () => {
      if (videoCtlRef.current) callRef.current?.sendMessage({ type: "video_control", action: "pause" });
      void el.play().catch(() => {});
    };
    el.addEventListener("pause", onPause);
    return () => el.removeEventListener("pause", onPause);
  }, [remote]); // eslint-disable-line react-hooks/exhaustive-deps
  const stage = useRef<HTMLDivElement>(null);
  const fit = fitOverride ?? (contentShare ? "contain" : "cover");
  const [test, setTest] = useState<Extract<ChannelMessage, { type: "test" }> | null>(null);
  const [homework, setHomework] = useState<HomeworkMessage[]>([]);
  const [homeworkOpen, setHomeworkOpen] = useState(false);
  const [recAsk, setRecAsk] = useState(false);
  const [recActive, setRecActive] = useState(false);
  const callRef = useRef<Call | null>(null);
  // Gösterilen videonun durumu terapiste bildirilir (ne izlendiğini görebilsin).
  const reportMedia = useCallback((id: string, s: MediaReport) => {
    callRef.current?.sendMessage({ type: "media_state", id, ...s });
  }, []);
  // Ayarlar menüsü: kendi gönderdiğim görüntünün kalitesi.
  const [menu, setMenu] = useState(false);
  const [quality, setQualityState] = useState<QualityPreset>("auto");
  const qualityRef = useRef(quality);
  const setQuality = (q: QualityPreset) => {
    qualityRef.current = q;
    setQualityState(q);
    void callRef.current?.setQuality(q);
  };
  // Ortak çizim: terapist başlatır. Gösterilen görsel arka plan olursa adresi oturum boyunca korunur.
  const upload = useUpload(() => callRef.current);
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const [boardVisible, setBoardVisible] = useState(true);
  const [backdropUrl, setBackdropUrl] = useState<string | null>(null);
  const board = useBoard("guest", (m) => callRef.current?.sendMessage(m) ?? false, state === "connected");
  useEffect(() => {
    setBoardVisible(true);
    setBackdropUrl(null);
  }, [board.session?.id]);
  const material = useIncomingMaterial(
    useCallback((id: string) => callRef.current?.sendMessage({ type: "material_received", id }), []),
  );
  // Tuvalin arka planı: terapistin az önce gösterdiği görsel. Adres burada saklanır; görsel
  // kapatılıp adresi iptal edilse de tuval oturum boyunca aynı görselle çalışır.
  useEffect(() => {
    const id = board.session?.backdropId;
    const cur = material.current;
    if (id && cur && cur.id === id && cur.url && !board.session?.pdf) setBackdropUrl(cur.url);
  }, [board.session?.backdropId, material.current?.id, material.current?.url]); // eslint-disable-line react-hooks/exhaustive-deps

  // Terapist PDF üzerinde çiziyorsa: gelen PDF'nin ilgili sayfası görsele çevrilip tuvale arka plan olur.
  const [pdfRetry, setPdfRetry] = useState(0);
  const [pdfError, setPdfError] = useState(false);
  const pdfId = board.session?.pdf ? board.session.backdropId : null;
  const pdfPage = board.session?.pdf?.page;
  const pdfBlob = pdfId && material.current?.id === pdfId ? material.current.blob : undefined;
  const [loadedPdf, setLoadedPdf] = useState<{ blob: Blob; doc: PdfDoc } | null>(null);
  useEffect(() => {
    setPdfError(false);
    setLoadedPdf(null);
    if (!pdfId) return;
    if (!pdfBlob) {
      const timer = setTimeout(() => setPdfError(true), 15000);
      return () => clearTimeout(timer);
    }
    let live = true;
    let doc: PdfDoc | undefined;
    void (async () => {
      try {
        const bytes = new Uint8Array(await pdfBlob.arrayBuffer());
        if (!live) return;
        doc = await openPdf(bytes);
        if (live) setLoadedPdf({ blob: pdfBlob, doc });
        else doc.destroy();
      } catch {
        if (live) setPdfError(true);
      }
    })();
    return () => { live = false; doc?.destroy(); };
  }, [pdfId, pdfBlob, pdfRetry]);

  useEffect(() => {
    if (!pdfPage) return;
    setBackdropUrl(null);
    if (!loadedPdf || loadedPdf.blob !== pdfBlob) return;
    let live = true;
    let url: string | undefined;
    setPdfError(false);
    void loadedPdf.doc.render(pdfPage).then(img => {
      if (!live) return URL.revokeObjectURL(img.url);
      url = img.url;
      const image = new Image();
      image.onload = () => { if (live) setBackdropUrl(img.url); };
      image.onerror = () => { if (live) setPdfError(true); };
      image.src = img.url;
    }).catch(() => { if (live) setPdfError(true); });
    return () => { live = false; if (url) URL.revokeObjectURL(url); };
  }, [board.session?.id, pdfPage, loadedPdf, pdfBlob]);

  // Geri tuşu: açık ekranı kapatır, görüşmeden çıkarmaz (bkz. backStack.ts).
  const [backHint, setBackHint] = useState(false);
  useBackClose(homework.length > 0 && homeworkOpen, () => setHomeworkOpen(false));
  useBackClose(!!material.current && !board.session?.pdf, material.clear);
  useBackClose(!!board.session && boardVisible, () => setBoardVisible(false));
  useBackClose(!!test, () => {
    /* Test doldurulurken geri tuşu testi kapatmaz (cevaplar kaybolmasın). */
  });
  useBackClose(menu, () => setMenu(false));
  useBackClose(testOpen, () => setTestOpen(false));
  useBackGuard(phase === "call", () => {
    setBackHint(true);
    setTimeout(() => setBackHint(false), 3000);
  });

  // Davet anahtarını adres çubuğundan ve geçmişten kaldır.
  useEffect(() => {
    if (invite) history.replaceState(null, "", window.location.pathname);
  }, [invite]);

  // Sayfa açıkken yeni bir davet bağlantısı açılırsa onu yükle.
  useEffect(() => {
    const onHash = () => {
      if (window.location.hash.includes("r=")) {
        try {
          sessionStorage.removeItem("mindcare-invite");
        } catch {
          /* depolama yok */
        }
        window.location.reload();
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const bye = (event: PageTransitionEvent) => { if (!event.persisted) void callRef.current?.hangup(); };
    window.addEventListener("pagehide", bye);
    return () => window.removeEventListener("pagehide", bye);
  }, []);

  const opening = useRef(false);
  useEffect(() => () => { local?.getTracks().forEach(track => track.stop()); }, [local]);
  const prepareMedia = async (audioOnly = false) => {
    if (opening.current) return;
    opening.current = true;
    setError(null);
    try {
      const s = await getLocalMedia(audioOnly);
      setLocal(s);
      setCamOn(s.getVideoTracks().length > 0);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      opening.current = false;
    }
  };

  const join = async () => {
    if (!invite || !local) return;
    setPhase("joining");
    setError(null);
    try {
      const r = await joinRoom(invite.room, invite.token);
      if (r !== "ok") {
        setError(t(REJECT_TEXT[r] ?? "Görüşmeye katılınamadı."));
        local.getTracks().forEach(track => track.stop());
        setPhase("rejected");
        return;
      }
      const call = new Call("guest", invite.room, local, {
        onMediaError: setError,
        onState: (s) => {
          setState(s);
          if (s === "connected") {
            // Veri kanalı bağlantıdan biraz sonra açılabilir; onam iletilene kadar birkaç kez dene.
            let tries = 0;
            const send = () => {
              if (!call.sendMessage({ type: "consent" }) && ++tries < 10) setTimeout(send, 1000);
            };
            send();
          }
          if (s === "ended") {
            local.getTracks().forEach((t) => t.stop());
            setPhase("left");
          }
        },
        onRemoteStream: setRemote,
        onStats: setStats,
        onMessage: (m) => {
          if (board.handle(m)) return;
          if (uploadRef.current.handle(m)) return;
          if (material.handle(m)) return;
          if (m.type === "content_share") {
            setContentShare(!!m.active);
            if (m.active && m.videoPaused !== undefined) {
              setVideoCtl(typeof m.videoPaused === "boolean" ? { paused: m.videoPaused } : null);
            }
            setFitOverride(null);
            if (!m.active) {
              // Paylaşım bitti: danışan paylaşım sırasında duraklattıysa görüntü donmuş kalmasın.
              setVideoCtl(null);
              void remoteVideo.current?.play().catch(() => {});
            }
            return;
          }
          if (m.type === "video_state") {
            setContentShare(true);
            setVideoCtl({ paused: !!m.paused });
            return;
          }
          if (m.type === "test") {
            if (Array.isArray(m.definition?.questions)) {
              setTest(m);
              call.sendMessage({ type: "test_received", requestId: m.requestId });
            }
            return;
          }
          if (m.type === "homework") {
            if (typeof m.id === "string" && typeof m.title === "string") {
              setHomework((list) => [m, ...list.filter((h) => h.id !== m.id)]);
              setHomeworkOpen(true);
              call.sendMessage({ type: "homework_received", id: m.id });
            }
            return;
          }
          if (m.type === "record_request") {
            setRecAsk(true);
            return;
          }
          if (m.type === "record_state") {
            setRecActive(m.active === true);
            if (m.active !== true) setRecAsk(false);
            return;
          }
          if (m.type === "test_cancel") {
            setTest((t) => (t?.requestId === m.requestId ? null : t));
            return;
          }
          setNotice(m);
          setTimeout(() => setNotice(null), 8000);
        },
      });
      callRef.current = call;
      void call.setQuality(qualityRef.current);
      setPhase("call");
      await call.start();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      callRef.current = null;
      setPhase("consent");
    }
  };

  const leave = async () => {
    await callRef.current?.hangup();
    callRef.current = null;
    local?.getTracks().forEach((t) => t.stop());
    setPhase("left");
  };

  // Ses ve görüntü cihazı seçimi (yan panel).
  const [devicesOpen, setDevicesOpen] = useState(false);
  const [outputId, setOutputId] = useState("");
  const [inputVersion, setInputVersion] = useState(0);
  const switchInput = async (kind: "audio" | "video", deviceId: string) => {
    if (!local) return;
    const track = await openInputTrack(kind, deviceId);
    track.enabled = kind === "audio" ? micOn : camOn;
    await commitInput(local, track, callRef.current);
    setInputVersion((v) => v + 1);
  };
  useEffect(() => {
    applySink(remoteVideo.current, outputId);
  }, [outputId, remote]);

  const toggle = async (kind: "audio" | "video") => {
    const tracks = kind === "audio" ? local?.getAudioTracks() : local?.getVideoTracks();
    if (local && !tracks?.some(t => t.readyState === "live")) {
      try {
        await switchInput(kind, "");
        local.getTracks().filter(t => t.kind === kind).forEach(t => (t.enabled = true));
        kind === "audio" ? setMicOn(true) : setCamOn(true);
        setError(null);
      } catch {
        setError("Cihaz açılamadı. İzinleri kontrol edip tekrar deneyin.");
      }
      return;
    }
    const next = kind === "audio" ? !micOn : !camOn;
    tracks?.forEach((t) => (t.enabled = next));
    kind === "audio" ? setMicOn(next) : setCamOn(next);
  };

  // Ön/arka kamera. Bazı telefonlar iki kamerayı aynı anda açamaz: önce eskisi kapatılır.
  // Yeni iz aynı yerel akışa konur; böylece bağlantı yeniden kurulsa da seçili kamera kalır.
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const [canFlip, setCanFlip] = useState(false);
  const [flipping, setFlipping] = useState(false);
  useEffect(() => {
    if (!local) return;
    navigator.mediaDevices
      ?.enumerateDevices()
      .then((d) => setCanFlip(d.filter((x) => x.kind === "videoinput").length > 1))
      .catch(() => {});
  }, [local]);

  const flipCamera = async () => {
    if (!local || flipping) return;
    setFlipping(true);
    setError(null);
    const open = async (mode: "user" | "environment", exact: boolean) =>
      (await navigator.mediaDevices.getUserMedia({
        video: { facingMode: exact ? { exact: mode } : mode, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } },
      })).getVideoTracks()[0];
    const next: "user" | "environment" = facing === "user" ? "environment" : "user";
    const old = local.getVideoTracks()[0];
    old?.stop();
    let track: MediaStreamTrack | undefined;
    let now = next;
    try {
      track = await open(next, true);
    } catch {
      setError(next === "environment" ? t("Arka kamera açılamadı.") : t("Ön kamera açılamadı."));
      now = facing;
      track = await open(facing, false).catch(() => undefined);
    }
    if (old) local.removeTrack(old);
    if (track) {
      track.enabled = camOn;
      try {
        await commitInput(local, track, callRef.current);
        setInputVersion(v => v + 1);
      } catch {
        setCamOn(false);
        setError("Kamera aktarılamadı. Kamerayı tekrar açın.");
      }
    } else {
      setCamOn(false);
      await callRef.current?.replaceTrack("video", null);
      setError("Kamera açılamadı. Kamerayı tekrar açın.");
    }
    setFacing(now);
    setFlipping(false);
  };

  const recover = useInputRecovery(phase === "call" ? local : null, micOn, camOn, switchInput);
  if (phase === "call") {
    return (
      <div className="relative flex h-full flex-col bg-bg">
        {state === "failed" && <button className="bg-warn p-3 text-black" onClick={() => callRef.current?.retryJoin()}>Bağlantı kurulamadı · Yeniden bağlan</button>}
        {error && <button className="bg-danger p-2 text-white" onClick={() => setError(null)}>{error} ×</button>}
        {recover && <button className="bg-warn p-2 text-black" onClick={recover}>Cihaz kesintisi · Ses ve görüntüyü geri yükle</button>}
        {backHint && (
          <div className="pointer-events-none fixed inset-x-0 top-3 z-50 mx-auto w-fit max-w-[90%] rounded-lg bg-black/85 px-4 py-2 text-center text-xs text-white shadow-lg">
            {t("Görüşmeden ayrılmak için kırmızı düğmeye basın")}
          </div>
        )}
        <div ref={stage} className="relative min-h-0 flex-1 bg-black">
          {remote ? (
            <VideoEl
              stream={remote}
              fit={fit}
              videoRef={remoteVideo}
              onClick={() => setFitOverride(fit === "contain" ? "cover" : "contain")}
            />
          ) : (
            <WaitingRoom reconnecting={state === "reconnecting"} />
          )}
          <div className="absolute bottom-3 right-3 aspect-[3/4] w-24 overflow-hidden rounded-xl border border-line bg-card shadow-xl landscape:aspect-video landscape:w-32 sm:bottom-4 sm:right-4 sm:aspect-[4/3] sm:w-48">
            {camOn ? <VideoEl key={facing} stream={local} muted mirrored={facing === "user"} /> : <div className="flex h-full items-center justify-center text-faint"><VideoOff /></div>}
          </div>
          <ConnectionBadge state={state} stats={stats} />
          {devicesOpen && (
            <DevicePanel
              local={local}
              version={inputVersion}
              outputId={outputId}
              onPickInput={switchInput}
              onPickOutput={setOutputId}
              onClose={() => setDevicesOpen(false)}
              t={t}
            />
          )}
          <RecordingNotice
            ask={recAsk}
            active={recActive}
            onAnswer={(ok) => {
              callRef.current?.sendMessage({ type: "record_response", accepted: ok });
              setRecAsk(false);
            }}
            onStop={() => callRef.current?.sendMessage({ type: "record_stop" })}
          />
          {remote && contentShare && (
            <div className="absolute inset-x-0 bottom-20 z-30 flex flex-col items-center gap-2 px-4 landscape:bottom-2 sm:bottom-6">
              {videoCtl && (
                <button
                  onClick={() => {
                    const sent = callRef.current?.sendMessage({ type: "video_control", action: videoCtl.paused ? "play" : "pause" });
                    if (!sent) setError("Video komutu iletilemedi. Bağlantı kurulunca tekrar deneyin.");
                  }}
                  className="flex items-center gap-1.5 rounded-lg bg-white px-4 py-2 text-sm font-medium text-black shadow-lg"
                >
                  {videoCtl.paused ? <Play size={15} /> : <Pause size={15} />} {videoCtl.paused ? t("Devam et") : t("Duraklat")}
                </button>
              )}
              {portrait && (
                <span className="flex items-center gap-1.5 rounded-lg bg-black/60 px-3 py-1.5 text-xs text-white">
                  <Smartphone size={13} className="rotate-90" /> {t("Daha büyük görmek için telefonu yan çevirin")}
                </span>
              )}
              <button
                onClick={() => enterFullscreen(remoteVideo.current, stage.current)}
                className="flex items-center gap-1.5 rounded-lg bg-accent-strong px-3 py-1.5 text-xs font-medium text-white shadow-lg"
              >
                <Maximize2 size={13} /> Tam ekran
              </button>
            </div>
          )}
          {notice?.type === "material" && (
            <div className="absolute left-1/2 top-4 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-line bg-panel px-4 py-3 text-sm shadow-xl">
              <FileText size={18} className="text-accent" /> {t("Terapistiniz bir materyal paylaştı:")} <b>{notice.title}</b>
            </div>
          )}
          {board.session && boardVisible && (
            <BoardOverlay
              boardApi={board}
              backdropUrl={backdropUrl}
              pdfError={pdfError}
              onRetry={() => setPdfRetry(n => n + 1)}
              onMinimize={() => setBoardVisible(false)}
              video={remote ? <VideoEl stream={remote} muted /> : null}
              selfVideo={local && camOn ? <VideoEl stream={local} muted mirrored={facing === "user"} /> : null}
            />
          )}
          {board.session && !boardVisible && (
            <button
              onClick={() => setBoardVisible(true)}
              className="absolute left-3 top-14 z-20 flex items-center gap-1.5 rounded-lg bg-accent-strong px-3 py-1.5 text-xs font-medium text-white shadow-lg"
            >
              <Pencil size={14} /> {t("Çizime dön")}
            </button>
          )}
          {material.current && !(board.session?.pdf && material.current.kind === "document") && (
            <MaterialView item={material.current} onClose={material.clear} control={material.control} onMediaState={reportMedia} />
          )}
          {homework.length > 0 && !homeworkOpen && (
            <button
              onClick={() => setHomeworkOpen(true)}
              className="absolute right-4 top-4 z-10 flex items-center gap-1.5 rounded-lg bg-accent-strong px-3 py-1.5 text-xs font-medium text-white shadow-lg"
            >
              <FileSignature size={14} /> {t("Ödevlerim")} ({homework.length})
            </button>
          )}
          {homework.length > 0 && homeworkOpen && <HomeworkView items={homework} onClose={() => setHomeworkOpen(false)} />}
          {test && (
            <TestForm
              key={test.requestId}
              test={test}
              onSubmit={(answers) =>
                callRef.current?.sendMessage({ type: "test_answers", requestId: test.requestId, answers }) ?? false
              }
              onDone={() => setTest(null)}
            />
          )}
        </div>
        <div className="relative flex shrink-0 items-center justify-center gap-3 border-t border-line bg-panel px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] landscape:pt-2 landscape:pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:gap-5">
          {menu && (
            <>
              <button className="fixed inset-0 z-30 cursor-default" aria-label={t("Ayarları kapat")} onClick={() => setMenu(false)} />
              <div className="absolute bottom-full left-1/2 z-40 mb-2 w-[min(92vw,340px)] -translate-x-1/2 rounded-2xl border border-line bg-panel p-4 shadow-2xl">
                <UploadSection upload={upload} />
                <AppointmentRequest getCall={() => callRef.current} />
                <button
                  onClick={() => {
                    setMenu(false);
                    setDevicesOpen(true);
                  }}
                  className="mb-4 flex h-11 w-full items-center justify-center gap-2 rounded-xl border border-line bg-card text-sm text-ink hover:bg-line"
                >
                  <SlidersHorizontal size={16} /> {t("Ses ve görüntü")}
                </button>
                <div className="mb-3 flex justify-end"><LangSwitch /></div>
                <QualityPicker value={quality} onChange={setQuality} />
                <p className="mt-3 text-[11px] leading-relaxed text-faint">
                  {t('Bu ayar yalnızca sizin kameranızdan giden görüntüyü etkiler. Görüntü donuyor ya da ses kesiliyorsa "Veri tasarrufu"nu deneyin.')}
                </p>
              </div>
            </>
          )}
          <Round on={micOn} onClick={() => toggle("audio")} icon={micOn ? Mic : MicOff} label={micOn ? t("Mikrofonu kapat") : t("Mikrofonu aç")} />
          <Round on={camOn} onClick={() => toggle("video")} icon={camOn ? Video : VideoOff} label={camOn ? t("Kamerayı kapat") : t("Kamerayı aç")} />
          {canFlip && (
            <Round
              on={!flipping}
              onClick={flipCamera}
              icon={SwitchCamera}
              label={facing === "user" ? t("Arka kameraya geç") : t("Ön kameraya geç")}
            />
          )}
          <Round on onClick={() => setMenu(!menu)} icon={MoreVertical} label={t("Ayarlar")} />
          <button onClick={leave} className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-danger text-white hover:bg-danger/80" aria-label={t("Görüşmeden ayrıl")}>
            <PhoneOff size={20} />
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full items-center justify-center overflow-y-auto p-4">
      <div className="w-full max-w-md rounded-2xl border border-line bg-panel p-6 sm:p-8">
        <div className="mb-5 flex items-center gap-2">
          <BrandMark size={36} />
          <span className="text-lg font-semibold">{BRAND_NAME}</span>
          <LangSwitch className="ml-auto" />
        </div>

        {phase === "invalid" && <p className="text-sm text-muted">{t("Bağlantı eksik veya hatalı. Lütfen terapistinizin gönderdiği bağlantıyı eksiksiz açın.")}</p>}
        {phase === "left" && (
          <>
            <p className="text-sm text-muted">{t("Görüşme sona erdi. Bu pencereyi kapatabilirsiniz.")}</p>
            <CrisisNote />
          </>
        )}
        {phase === "rejected" && <p className="text-sm text-danger">{error}</p>}

        {testOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/70 p-4">
            <ConnectionTest onClose={() => setTestOpen(false)} />
          </div>
        )}
        {(phase === "consent" || phase === "joining") && (
          <>
            <h1 className="text-xl font-semibold">{t("Görüşmeye katıl")}</h1>
            <p className="mt-2 text-sm text-muted">
              {t("Görüşme uçtan uca şifrelenir; siz ayrıca izin vermedikçe kaydedilmez. Katılmak için mikrofon izni gerekir. Kamera isteğe bağlıdır.")}
            </p>
            <div className="mt-5 aspect-video overflow-hidden rounded-xl border border-line bg-bg">
              {local ? (
                camOn ? <VideoEl key={facing} stream={local} muted mirrored={facing === "user"} /> : <div className="flex h-full items-center justify-center text-faint"><VideoOff /></div>
              ) : (
                <div className="flex h-full items-center justify-center">
                  <Button variant="subtle" onClick={() => void prepareMedia()}><Video size={16} /> {t("Kamera ve mikrofonu aç")}</Button>
                </div>
              )}
            </div>
            {!local && <Button variant="subtle" onClick={() => void prepareMedia(true)}>Yalnız sesle devam et</Button>}
            {local && (
              <div className="mt-3 flex justify-center gap-3">
                <Round on={micOn} onClick={() => toggle("audio")} icon={micOn ? Mic : MicOff} label={t("Mikrofon")} small />
                <Round on={camOn} onClick={() => toggle("video")} icon={camOn ? Video : VideoOff} label={t("Kamera")} small />
                {canFlip && <Round on={!flipping} onClick={flipCamera} icon={SwitchCamera} label={t("Kamerayı çevir")} small />}
              </div>
            )}
            {error && <p className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">{error}</p>}
            <label className="mt-4 flex cursor-pointer items-start gap-2.5 rounded-lg border border-line bg-card/60 p-3 text-xs leading-relaxed text-muted">
              <input
                type="checkbox"
                className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-accent)]"
                checked={consented}
                onChange={(e) => setConsented(e.target.checked)}
              />
              <span>
                {t("Görüşmenin görüntülü ve sesli olarak çevrim içi yapılmasını, görüşme sırasında terapistimin gönderdiği test ve ödevlere verdiğim yanıtların terapistime iletilmesini kabul ediyorum. Görüşme, ben ayrıca izin vermedikçe kaydedilmez. Görüşme süresince yalnız ve rahat konuşabileceğim bir yerde olacağım.")}
              </span>
            </label>
            <Button className="mt-4 w-full py-2.5" onClick={join} disabled={!local || !consented || phase === "joining"}>
              {phase === "joining" ? t("Katılınıyor…") : t("Görüşmeye Katıl")}
            </Button>
            <button onClick={() => setTestOpen(true)} className="mt-3 w-full text-center text-xs text-muted underline hover:text-ink">
              {t("Bağlantımı test et (kamera, mikrofon, internet)")}
            </button>
            <CrisisNote />
            <p className="mt-3 text-xs leading-relaxed text-faint">
              {t("Bu bağlantı size özeldir ve tek kullanımlıktır; başkalarıyla paylaşmayın. Bağlantı bilgileri yalnızca görüşmeyi kurmak için kullanılır. Terapistinizin gönderdiği test cevapları şifreli görüşme bağlantısıyla doğrudan terapistinize iletilir; bu sayfada veya bir sunucuda saklanmaz.")} <a href="./gizlilik.html" target="_blank" rel="noopener" className="underline hover:text-ink">{t("Gizlilik politikası ve aydınlatma metni")}</a>.
            </p>
          </>
        )}
      </div>
    </div>
  );
}

/** Bu sayfa acil yardım kanalı değildir; kriz anında nereye başvurulacağı. */
function CrisisNote() {
  return (
    <p className="mt-4 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs leading-relaxed text-warn">
      {t("Bu görüşme acil yardım hattı değildir. Kendinize veya bir başkasına zarar verme düşünceniz varsa ya da acil bir durumdaysanız")} <b>112</b>{t("'yi arayın.")}
    </p>
  );
}

/** Danışanın kendi bağlantı durumu: zayıf bağlantı ve yeniden bağlanma açıkça gösterilir. */
function ConnectionBadge({ state, stats }: { state: CallState; stats: CallStats | null }) {
  const weak = state === "connected" && stats !== null &&
    ((stats.packetLossPct ?? 0) > 8 || (stats.rttMs ?? 0) > 400);
  const [text, tone] =
    state === "reconnecting" ? [t("Bağlantı koptu, yeniden bağlanılıyor…"), "bg-warn/90 text-black"]
    : state !== "connected" ? [t("Bağlanıyor"), "bg-black/50 text-white"]
    : weak ? [t("Bağlantınız zayıf; görüntü donabilir"), "bg-warn/90 text-black"]
    : [t("Şifreli görüşme"), "bg-black/50 text-white"];
  return (
    <div className={cx("absolute left-4 top-4 flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs backdrop-blur", tone)} role="status">
      <Lock size={12} /> {text}
    </div>
  );
}

function Round({ on, onClick, icon: Icon, label, small }: { on: boolean; onClick: () => void; icon: typeof Mic; label: string; small?: boolean }) {
  return (
    <button
      onClick={onClick}
      aria-label={label}
      title={label}
      className={cx(
        "flex shrink-0 items-center justify-center rounded-full border",
        small ? "h-10 w-10" : "h-12 w-12",
        on ? "border-line bg-card text-ink hover:bg-line" : "border-danger/50 bg-danger/15 text-danger",
      )}
    >
      <Icon size={small ? 17 : 20} />
    </button>
  );
}
