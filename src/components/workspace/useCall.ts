import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { resolvePatientAppUrl } from "../../lib/config";
import {
  buildIceServers, commitInput, Call, type CallState, type CallStats, type ChannelMessage, createInvite, getLocalMedia, type Invite,
  openInputTrack, type QualityPreset,
} from "../../lib/rtc";

/** Terapist tarafı görüşme durumu: yerel medya, davet, bağlantı ve ekran paylaşımı. */
export function useCall() {
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [remote, setRemote] = useState<MediaStream | null>(null);
  const [state, setState] = useState<CallState>("idle");
  const [stats, setStats] = useState<CallStats | null>(null);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [micOn, setMicOn] = useState(true);
  const [camOn, setCamOn] = useState(true);
  const [screen, setScreen] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [turnWarning, setTurnWarning] = useState<string | null>(null);
  // Kendi gönderdiğim görüntünün kalitesi; görüşmeler arasında korunur.
  const [quality, setQualityState] = useState<QualityPreset>("auto");
  const qualityRef = useRef(quality);
  const setQuality = useCallback((q: QualityPreset) => {
    qualityRef.current = q;
    setQualityState(q);
    void callRef.current?.setQuality(q);
  }, []);
  const callRef = useRef<Call | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  localRef.current = local;
  // Danışandan gelen veri kanalı mesajlarını dinleyen bileşenler (ör. test cevapları).
  const listeners = useRef(new Set<(m: ChannelMessage) => void>());
  const onMessage = useCallback((fn: (m: ChannelMessage) => void) => {
    listeners.current.add(fn);
    return () => {
      listeners.current.delete(fn);
    };
  }, []);

  const ensureLocal = useCallback(async (audioOnly = false) => {
    if (localRef.current) return localRef.current;
    const s = await getLocalMedia(audioOnly);
    localRef.current = s;
    setLocal(s);
    setMicOn(s.getAudioTracks().some((t) => t.enabled));
    setCamOn(s.getVideoTracks().some((t) => t.enabled));
    return s;
  }, []);

  const start = useCallback(async (audioOnly = false) => {
    setError(null);
    try {
      const media = await ensureLocal(audioOnly);
      const settings = await api.getSettings();
      const ttl = Number(settings.invite_ttl_minutes ?? 30) || 30;
      const inv = await createInvite(resolvePatientAppUrl(settings.patient_app_url), ttl, settings.intro_video_url);
      // Öncelik Cloudflare TURN (her görüşme için geçici kimlik bilgisi); yoksa elle girilmiş
      // TURN; o da yoksa yalnızca STUN. Cloudflare'e ulaşılamazsa görüşme yine başlar.
      let ice = buildIceServers({
        url: settings.turn_url ?? "",
        username: settings.turn_username ?? "",
        credential: settings.turn_credential ?? "",
      });
      setTurnWarning(null);
      try {
        const cf = await api.generateTurnServers();
        if (cf?.length) ice = cf;
        if (!ice.some(server => [server.urls].flat().some(url => /^turns?:/i.test(url)))) {
          setTurnWarning("Aktarıcı sunucu ayarlanmamış. Bazı mobil ağlarda bağlantı kurulamayabilir.");
        }
      } catch (e) {
        setTurnWarning(ice.length > 1 ? "Yedek TURN sunucusu kullanılacak." :
          `TURN sunucusu alınamadı (${e instanceof Error ? e.message : String(e)}). Görüşme yalnızca doğrudan bağlantıyla denenecek; bazı ağlarda bağlanamayabilir.`,
        );
      }
      const call = new Call("host", inv.room, media, {
        onState: setState,
        onMediaError: setError,
        onRemoteStream: setRemote,
        onStats: setStats,
        onMessage: (m) => listeners.current.forEach((fn) => fn(m)),
      }, ice);
      callRef.current = call;
      void call.setQuality(qualityRef.current);
      await call.start();
      if (callRef.current === call) setInvite(inv);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      const failed = callRef.current;
      callRef.current = null;
      await failed?.hangup().catch(() => {});
      setInvite(null);
      localRef.current?.getTracks().forEach(t => t.stop());
      localRef.current = null;
      setLocal(null);
      setState("failed");
    }
  }, [ensureLocal]);

  const stopScreen = useCallback(() => {
    screen?.getTracks().forEach((t) => t.stop());
    setScreen(null);
    const cam = localRef.current?.getVideoTracks()[0] ?? null;
    callRef.current?.replaceTrack("video", cam);
    callRef.current?.setVideoProfile("camera");
  }, [screen]);

  // ── Materyal videosu: bilgisayarda oynatılır, görüntüsü kameranın, sesi (terapistin
  //    mikrofonuyla karıştırılarak) mikrofonun yerine danışana gider. Dosya gönderilmez.
  const [videoShare, setVideoShare] = useState<VideoShare | null>(null);
  const [videoPaused, setVideoPaused] = useState(false);
  const videoRef = useRef<VideoShare | null>(null);
  videoRef.current = videoShare;

  // Danışan videoyu duraklat/oynat isterse terapistteki oynatıcı da uyar; durum geri bildirilir (onplay/onpause).
  useEffect(
    () =>
      onMessage((m) => {
        if (m.type !== "video_control") return;
        const v = videoRef.current;
        if (!v) return;
        if (m.action === "pause") v.el.pause();
        else if (m.action === "play") void v.el.play().catch(() => {
          setError("Video devam ettirilemedi. Oynat düğmesine tekrar basın.");
          callRef.current?.sendMessage({ type: "video_state", paused: v.el.paused });
        });
      }),
    [onMessage],
  );

  const stopVideo = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.el.pause();
    v.el.removeAttribute("src");
    v.ctx.close().catch(() => {});
    URL.revokeObjectURL(v.url);
    videoRef.current = null;
    setVideoShare(null);
    callRef.current?.replaceTrack("video", localRef.current?.getVideoTracks()[0] ?? null);
    callRef.current?.replaceTrack("audio", localRef.current?.getAudioTracks()[0] ?? null);
  }, []);

  const showVideo = async (bytes: BlobPart, mime: string, title: string) => {
    if (screen) stopScreen();
    stopVideo();
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
    const el = document.createElement("video");
    el.src = url;
    el.playsInline = true;
    const ctx = new AudioContext();
    const fail = (msg: string) => {
      ctx.close().catch(() => {});
      URL.revokeObjectURL(url);
      return new Error(msg);
    };
    const mixed = ctx.createMediaStreamDestination();
    const source = ctx.createMediaElementSource(el);
    source.connect(ctx.destination); // terapist de duysun
    source.connect(mixed);
    const mic = localRef.current?.getAudioTracks()[0];
    if (mic) ctx.createMediaStreamSource(new MediaStream([mic])).connect(mixed);
    try {
      await el.play();
    } catch {
      throw fail("Video bu cihazda oynatılamadı. Biçimi desteklenmiyor olabilir (iPhone/HEVC, MOV, MKV, AVI); MP4 (H.264) ya da WebM biçimine çevirip yeniden ekleyin.");
    }
    const vtrack = (el as HTMLVideoElement & { captureStream(): MediaStream }).captureStream().getVideoTracks()[0];
    if (!vtrack) throw fail("Videodan görüntü alınamadı.");
    el.onplay = () => {
      setVideoPaused(false);
      callRef.current?.sendMessage({ type: "video_state", paused: false });
    };
    el.onpause = () => {
      setVideoPaused(true);
      callRef.current?.sendMessage({ type: "video_state", paused: true });
    };
    callRef.current?.sendMessage({ type: "video_state", paused: false });
    callRef.current?.replaceTrack("video", vtrack);
    callRef.current?.replaceTrack("audio", mixed.stream.getAudioTracks()[0] ?? null);
    callRef.current?.setVideoProfile("camera");
    setVideoPaused(false);
    setVideoShare({ el, stream: new MediaStream([vtrack]), ctx, url, title });
  };

  /**
   * Yeni davet bağlantısı: danışan geç kaldıysa veya başka cihazdan katılacaksa. Eski oda kapatılır
   * (eski bağlantı geçersiz olur), kamera/mikrofon ve seans süresi olduğu gibi kalır.
   */
  const [renewing, setRenewing] = useState(false);
  const renewInvite = useCallback(async () => {
    if (renewing) return;
    setRenewing(true);
    try {
      stopVideo();
      screen?.getTracks().forEach((t) => t.stop());
      setScreen(null);
      const old = callRef.current;
      callRef.current = null;
      await old?.hangup();
      setRemote(null);
      setStats(null);
      await start();
    } finally {
      setRenewing(false);
    }
  }, [renewing, screen, start, stopVideo]);

  const hangup = useCallback(async () => {
    stopVideo();
    const call = callRef.current;
    callRef.current = null;
    await call?.hangup();
    screen?.getTracks().forEach((t) => t.stop());
    setScreen(null);
    localRef.current?.getTracks().forEach((t) => t.stop());
    localRef.current = null;
    setLocal(null);
    setRemote(null);
    setInvite(null);
    setStats(null);
    setState("idle");
  }, [screen, stopVideo]);

  // Cihaz seçimi: mikrofon/kamera değişince yeni iz aynı yerel akışa konur (yeniden bağlanmada da korunur).
  const [outputId, setOutputId] = useState("");
  const [inputVersion, setInputVersion] = useState(0);
  const switchInput = async (kind: "audio" | "video", deviceId: string) => {
    const stream = localRef.current ?? (await ensureLocal());
    const track = await openInputTrack(kind, deviceId);
    track.enabled = kind === "audio" ? micOn : camOn;
    if (kind === "audio" && videoRef.current) stopVideo();
    const sharing = kind === "video" && (screen || videoRef.current);
    await commitInput(stream, track, sharing ? null : callRef.current);
    setInputVersion((v) => v + 1);
  };

  const toggleMic = () => {
    if (localRef.current && !localRef.current.getAudioTracks().some(t => t.readyState === "live")) {
      void switchInput("audio", "").then(() => {
        localRef.current?.getAudioTracks().forEach(t => (t.enabled = true));
        setMicOn(true);
      }).catch(() => setError("Mikrofon açılamadı. İzni kontrol edin."));
      return;
    }
    const next = !micOn;
    localRef.current?.getAudioTracks().forEach((t) => (t.enabled = next));
    setMicOn(next);
  };

  const toggleCam = async () => {
    if (!localRef.current) {
      try {
        await ensureLocal();
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    if (!localRef.current.getVideoTracks().some(t => t.readyState === "live")) {
      try {
        await switchInput("video", "");
      } catch {
        setError("Kamera açılamadı. İzni kontrol edin.");
        return;
      }
      localRef.current.getVideoTracks().forEach(t => (t.enabled = true));
      setCamOn(true);
      return;
    }
    const next = !camOn;
    localRef.current.getVideoTracks().forEach((t) => (t.enabled = next));
    setCamOn(next);
  };

  const shareScreen = async () => {
    if (screen) return stopScreen();
    stopVideo();
    try {
      const s = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15, max: 30 } },
        audio: false,
      });
      const track = s.getVideoTracks()[0]!;
      // Kodlayıcıya içeriğin metin/ayrıntı olduğunu söyler: netlik akıcılıktan önce gelir.
      track.contentHint = "detail";
      track.onended = () => {
        setScreen(null);
        callRef.current?.replaceTrack("video", localRef.current?.getVideoTracks()[0] ?? null);
        callRef.current?.setVideoProfile("camera");
      };
      callRef.current?.replaceTrack("video", track);
      callRef.current?.setVideoProfile("screen");
      setScreen(s);
    } catch {
      /* kullanıcı vazgeçti */
    }
  };

  /** Danışana mesaj gönderir; görüşme yoksa veya kanal açık değilse `false` döner. */
  const sendMessage = (m: ChannelMessage): boolean => callRef.current?.sendMessage(m) ?? false;
  /** Büyük aktarımlar için kanal tamponunu bekleyerek gönderir. */
  const sendBuffered = (m: ChannelMessage): Promise<boolean> =>
    callRef.current?.sendBuffered(m) ?? Promise.resolve(false);

  // Danışana, görüntüde ekran/video paylaşımı olup olmadığını bildir (sığdırma için). Bağlantı
  // yeniden kurulunca da tekrar gönderilir; veri kanalı o an henüz açık değilse kısa süre sonra denenir.
  const contentShared = !!screen || !!videoShare;
  useEffect(() => {
    if (state !== "connected") return;
    const send = () => {
      const call = callRef.current;
      const paused = videoShare ? videoShare.el.paused : null;
      if (!call?.sendMessage({ type: "content_share", active: contentShared, videoPaused: paused })) return false;
      return paused === null || call.sendMessage({ type: "video_state", paused });
    };
    if (send()) return;
    let tries = 0;
    const timer = setInterval(() => {
      if (send() || ++tries >= 12) clearInterval(timer);
    }, 750);
    return () => clearInterval(timer);
  }, [contentShared, state, videoShare, videoPaused]);

  // Bileşen kaldırılırsa (uygulama kapanırken) bağlantıyı ve cihazları kapat.
  useEffect(() => () => {
    callRef.current?.hangup();
    localRef.current?.getTracks().forEach((t) => t.stop());
  }, []);

  return {
    local, remote, state, stats, invite, micOn, camOn, screen, error, turnWarning, videoShare, videoPaused,
    inCall: callRef.current !== null || (state !== "idle" && state !== "ended" && state !== "failed"),
    outputId, setOutputId, switchInput, inputVersion,
    start, hangup, toggleMic, toggleCam, shareScreen, stopScreen, sendMessage, sendBuffered, onMessage, ensureLocal,
    showVideo, stopVideo, renewInvite, renewing, quality, setQuality,
    clearError: () => setError(null),
  };
}

export type CallApi = ReturnType<typeof useCall>;

/** Danışana yayınlanan materyal videosu. */
export interface VideoShare {
  el: HTMLVideoElement;
  /** Önizleme için yalnızca görüntü izi. */
  stream: MediaStream;
  ctx: AudioContext;
  url: string;
  title: string;
}
