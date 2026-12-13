// WebRTC görüşmesi ve Supabase Realtime sinyalleşmesi.
// Terapist ve danışan istemcileri bu modülü ortak kullanır.
//
// Akış:
//   1. Terapist anonim oturum açar, rastgele oda kimliği + davet anahtarı üretir,
//      anahtarın SHA-256 özetini `create_call_room` ile kaydeder.
//   2. Danışan davet bağlantısını açar, anonim oturum açar, `join_call_room`
//      ile anahtarı doğrular (tek kullanımlık, süreli).
//   3. İki taraf `room:<id>` özel Realtime kanalına abone olur. Kanala yalnızca
//      odanın iki katılımcısı erişebilir (realtime.messages RLS).
//   4. Danışan `hello` gönderir → terapist ICE ayarlarını ve SDP offer'ı yollar →
//      danışan answer döner → ICE adayları karşılıklı iletilir.
//   5. Görüşme bitince terapist `end_call_room` çağırır; kanal erişimi kapanır.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_STUN, SUPABASE_KEY, SUPABASE_URL } from "./config";
import type { BoardMessage } from "./board";
import { introParam } from "./share";
import type { Answers, TestDefinition } from "./tests";

let client: SupabaseClient | null = null;

export function supabase(): SupabaseClient {
  if (!client) {
    client = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: true, autoRefreshToken: true, storageKey: "mindcare-signal-auth" },
    });
  }
  return client;
}

export async function ensureSignedIn(): Promise<void> {
  const sb = supabase();
  const { data } = await sb.auth.getSession();
  if (!data.session) {
    const { error } = await sb.auth.signInAnonymously();
    if (error) {
      if (error.message.toLowerCase().includes("anonymous")) {
        throw new Error("Supabase projesinde anonim girişler kapalı. Authentication → Sign In / Providers → \"Allow anonymous sign-ins\" açılmalı.");
      }
      throw new Error(`Sinyalleşme sunucusuna bağlanılamadı: ${error.message}`);
    }
  }
  // Realtime erişim anahtarını supabase-js oturumdan kendisi alır; elle setAuth gerekmez.
}

export function randomToken(bytes: number): string {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ───────────────────────────── Oda yönetimi ─────────────────────────────

export interface Invite {
  room: string;
  token: string;
  expiresAt: Date;
  link: string;
}

export async function createInvite(patientAppUrl: string, ttlMinutes: number, introVideo?: string): Promise<Invite> {
  await ensureSignedIn();
  const room = randomToken(16);
  const token = randomToken(32);
  const { data, error } = await supabase().rpc("create_call_room", {
    p_room: room,
    p_token_hash: await sha256Hex(token),
    p_ttl_minutes: ttlMinutes,
  });
  if (error) throw new Error(`Davet oluşturulamadı: ${error.message}`);
  // Anahtar URL'nin # kısmında: tarayıcı bu kısmı hiçbir sunucuya göndermez.
  const link = `${patientAppUrl.replace(/\/+$/, "")}/#r=${room}&t=${token}${introParam(introVideo)}`;
  return { room, token, expiresAt: new Date(data as string), link };
}

export type JoinResult = "ok" | "not_found" | "ended" | "used" | "expired" | "host" | "unauthenticated";

export async function joinRoom(room: string, token: string): Promise<JoinResult> {
  await ensureSignedIn();
  const { data, error } = await supabase().rpc("join_call_room", { p_room: room, p_token: token });
  if (error) throw new Error(`Davet doğrulanamadı: ${error.message}`);
  return data as JoinResult;
}

export async function endRoom(room: string): Promise<void> {
  await supabase().rpc("end_call_room", { p_room: room });
}

// ───────────────────────────── Görüşme ─────────────────────────────

export type CallState = "idle" | "waiting" | "connecting" | "connected" | "reconnecting" | "ended" | "failed";

export interface VideoStats {
  width: number | null;
  height: number | null;
  fps: number | null;
  kbps: number | null;
}

export interface CallStats {
  route: "p2p" | "turn" | "unknown";
  rttMs: number | null;
  packetLossPct: number | null;
  /** Gönderilen görüntü ve tarayıcının kaliteyi neden kıstığı ("bandwidth", "cpu", "none"). */
  outgoing?: VideoStats & { limitation: string | null; codec: string | null };
  /** Karşıdan gelen görüntü. */
  incoming?: VideoStats & { bufferMs: number | null; dropped: number | null };
  /** Gelen sesin oynatma tamponu gecikmesi. */
  audioBufferMs?: number | null;
  /** Tarayıcının tahmini giden bant genişliği. */
  availableKbps?: number | null;
}

export interface CallHandlers {
  onMediaError?: (message: string) => void;
  onState: (s: CallState) => void;
  onRemoteStream: (s: MediaStream | null) => void;
  onStats?: (s: CallStats) => void;
  onMessage?: (m: ChannelMessage) => void;
  onIceConfig?: (servers: RTCIceServer[]) => void;
}

// Veri kanalı mesajları. Kanal iki uç arasında DTLS ile şifrelidir ve sunucudan geçmez
// (TURN kullanılsa bile aktarıcı içeriği okuyamaz).
/** Veri kanalından gelen ham metni doğrular: nesne olmalı, `type` metin olmalı, boyut sınırlı (parça 16 KB). */
export function parseChannelMessage(raw: unknown): ChannelMessage | null {
  if (typeof raw !== "string" || raw.length > 256 * 1024) return null;
  try {
    const m: unknown = JSON.parse(raw);
    if (m && typeof m === "object" && !Array.isArray(m) && typeof (m as { type?: unknown }).type === "string") {
      return m as ChannelMessage;
    }
  } catch {
    /* geçersiz */
  }
  return null;
}

export type ChannelMessage =
  | { type: "text"; text: string }
  | { type: "material"; title: string; category: string }
  // Terapist → danışan: doldurulacak test.
  | { type: "test"; requestId: string; title: string; instructions: string | null; definition: TestDefinition }
  // Danışan → terapist: test ulaştı ve ekranda. Gelmezse danışan sayfası eski sürümdür.
  | { type: "test_received"; requestId: string }
  // Terapist → danışan: gönderilen test geri çekildi.
  | { type: "test_cancel"; requestId: string }
  // Danışan → terapist: test cevapları. Puan terapist tarafında hesaplanır.
  | { type: "test_answers"; requestId: string; answers: Answers }
  // Terapist → danışan: ödev. Danışan sayfası kalıcı değildir; danışan ödevi indirip saklar.
  | { type: "homework"; id: string; title: string; description: string | null; due: string | null }
  // Danışan → terapist: ödev ekrana ulaştı.
  | { type: "homework_received"; id: string }
  // Terapist → danışan: materyal gösterimi. Alıntıda metin doğrudan gelir; görsel ve
  // belgede ardından `material_chunk` parçaları (base64) ve `material_end` gelir.
  // `link`: dosya gönderilmez; danışan sayfası bağlantıyı kendi doğrular (YouTube ise gömülü oynatır).
  | { type: "material_show"; id: string; title: string; kind: "image" | "document" | "quote" | "link"; mime: string; size: number; text?: string; url?: string }
  | { type: "material_chunk"; id: string; data: string }
  | { type: "material_end"; id: string }
  | { type: "material_hide"; id: string }
  // Danışan → terapist: materyal eksiksiz ulaştı ve gösteriliyor.
  | { type: "material_received"; id: string }
  // Terapist → danışan: görüntüde ekran paylaşımı veya materyal videosu var mı. Danışan sayfası
  // bu durumda görüntüyü kırpmadan sığdırır (yatay ekran dikey telefonda yarım görünmesin).
  | { type: "content_share"; active: boolean; videoPaused?: boolean | null }
  // Terapist → danışan: paylaşılan yerel video duraklatıldı mı. Danışan → terapist: danışan duraklat/oynat istedi
  // (danışanın kendi ekranında duraklatması kaynağı durdurmaz; bu mesajla terapistin videosu da durur).
  | { type: "video_state"; paused: boolean }
  | { type: "video_control"; action: "play" | "pause" }
  // Kayıt (yalnızca danışanın açık onayıyla): terapist ister, danışan yanıtlar; kayıt sürerken iki taraf göstergeyi görür.
  | { type: "record_request" }
  | { type: "record_response"; accepted: boolean }
  | { type: "record_state"; active: boolean }
  | { type: "record_stop" }
  // Danışan → terapist: randevu talebi (yalnızca görüşme sırasında, veri kanalıyla; hiçbir sunucuya yazılmaz).
  | { type: "appointment_request"; date: string; time: string; note: string }
  // Danışan → terapist: danışan katılırken çevrim içi görüşme onamını işaretledi.
  | { type: "consent" }
  // Danışan → terapist: gösterilen videonun (YouTube) danışandaki durumu.
  | { type: "media_state"; id: string; state: MediaState; time: number; duration: number }
  // Terapist → danışan: videoyu uzaktan oynat / duraklat / ileri-geri al.
  | { type: "media_control"; id: string; action: "play" | "pause" | "seek"; time?: number }
  // Danışan → terapist: danışanın gönderdiği dosya. Başlık, parçalar (base64), bitiş; terapist
  // sonunda `upload_result` ile kaydedildiğini (ya da neden reddedildiğini) bildirir.
  | { type: "upload_start"; id: string; name: string; mime: string; size: number }
  | { type: "upload_chunk"; id: string; data: string }
  | { type: "upload_end"; id: string }
  | { type: "upload_result"; id: string; ok: boolean; error?: string }
  | BoardMessage;

export type MediaState = "unstarted" | "playing" | "paused" | "buffering" | "ended";

/** Kişinin kendi gönderdiği kamera görüntüsü için kalite seçimi. */
export type QualityPreset = "auto" | "balanced" | "saver";
export const QUALITY_PRESETS: { id: QualityPreset; label: string; hint: string }[] = [
  { id: "auto", label: "Otomatik (en iyi)", hint: "Bağlantı elverdiği kadar yüksek kalite." },
  { id: "balanced", label: "Dengeli", hint: "Orta kalite; zayıf bağlantıda daha akıcı." },
  { id: "saver", label: "Veri tasarrufu", hint: "Düşük kalite; mobil veride az kota harcar, ses önceliklidir." },
];
const CAMERA_QUALITY: Record<QualityPreset, { bitrate: number; scale: number; fps: number }> = {
  auto: { bitrate: 4_000_000, scale: 1, fps: 30 }, // Full HD kamerada net görüntü (bağlantı elverdiği kadar)
  balanced: { bitrate: 1_800_000, scale: 1.5, fps: 30 },
  saver: { bitrate: 400_000, scale: 2.5, fps: 15 },
};

export type Signal =
  | { kind: "hello"; attempt?: string }
  | { kind: "config"; iceServers: RTCIceServer[] }
  // `restart`: mevcut bağlantıda yeni ağ yolu arama (ICE restart); danışan bağlantıyı yıkmadan yanıtlar.
  | { kind: "offer"; sdp: RTCSessionDescriptionInit; restart?: boolean }
  | { kind: "answer"; sdp: RTCSessionDescriptionInit }
  | { kind: "ice"; candidate: RTCIceCandidateInit }
  | { kind: "bye" };

/** Sinyalleşme taşıyıcısı. Canlıda Supabase Realtime; testlerde aynı sayfa içi bir köprü. */
export interface SignalTransport {
  send(s: Signal): void;
  close(): Promise<void>;
}
export type TransportFactory = (room: string, onSignal: (s: Signal) => void) => Promise<SignalTransport>;

/** Supabase Realtime özel kanalı üzerinden sinyalleşme (varsayılan). */
export const supabaseTransport: TransportFactory = async (room, onSignal) => {
  await ensureSignedIn();
  const ch = supabase().channel(`room:${room}`, {
    config: { private: true, broadcast: { self: false, ack: true } },
  });
  ch.on("broadcast", { event: "signal" }, ({ payload }) => onSignal(payload as Signal));
  await new Promise<void>((resolve, reject) => {
    ch.subscribe((status, err) => {
      if (status === "SUBSCRIBED") resolve();
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        reject(new Error(`Sinyalleşme kanalına bağlanılamadı${err ? `: ${err.message}` : ""}`));
      }
    });
  }).catch(async error => {
    await supabase().removeChannel(ch).catch(() => {});
    throw error;
  });
  return {
    send: (s) => void ch.send({ type: "broadcast", event: "signal", payload: s }).catch(() => {}),
    close: async () => {
      await supabase().removeChannel(ch);
    },
  };
};

/** Kopma bu kadar sürerse terapist tarafı yeni ağ yolu arar (ICE restart). */
const RESTART_AFTER_MS = 3000;
/** Yeni ağ yolu araması bu aralıkla tekrarlanır. */
const RESTART_RETRY_MS = 8000;
/** Bağlantı bu kadar süre dönmezse danışan bağlantının baştan kurulmasını ister. */
const GUEST_REBUILD_AFTER_MS = 15000;

export interface TurnConfig {
  url: string;
  username: string;
  credential: string;
}

export function buildIceServers(turn?: TurnConfig | null): RTCIceServer[] {
  const servers: RTCIceServer[] = [{ urls: DEFAULT_STUN }];
  if (turn?.url) {
    servers.push({
      urls: turn.url.split(",").map((u) => u.trim()).filter(Boolean),
      username: turn.username,
      credential: turn.credential,
    });
  }
  return servers;
}

export class Call {
  private transport: SignalTransport | null = null;
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  /** Çizim için ikinci kanal: dosya aktarımı `dc`yi doldursa bile çizgiler sırada beklemez. */
  private live: RTCDataChannel | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private videoProfile: "camera" | "screen" = "camera";
  private quality: QualityPreset = "auto";
  private lastLoss = { lost: 0, received: 0 };
  private lastBytes = { sent: 0, received: 0, at: 0 };
  private iceServers: RTCIceServer[];
  private closed = false;
  private joinTimer?: ReturnType<typeof setTimeout>;
  private attempt = "";
  private readonly retired = new Set<string>();
  private negotiated = new Map<string, RTCRtpSender>();

  private stopJoining() {
    clearTimeout(this.joinTimer);
    this.joinTimer = undefined;
  }

  retryJoin() {
    if (this.closed || this.role !== "guest" || !this.transport || this.pc?.connectionState === "connected") return;
    this.stopJoining();
    this.attempt = crypto.randomUUID();
    this.h.onState(this.pc ? "reconnecting" : "connecting");
    let count = 0;
    const request = () => {
      if (this.closed || this.pc?.connectionState === "connected") return;
      if (++count > 3) {
        this.h.onState("failed");
        return;
      }
      this.send({ kind: "hello", attempt: this.attempt });
      this.joinTimer = setTimeout(request, 6000);
    };
    request();
  }

  constructor(
    private role: "host" | "guest",
    private room: string,
    private localStream: MediaStream,
    private h: CallHandlers,
    iceServers?: RTCIceServer[],
    private transportFactory: TransportFactory = supabaseTransport,
  ) {
    this.iceServers = iceServers ?? buildIceServers();
  }

  async start(): Promise<void> {
    this.h.onState(this.role === "host" ? "waiting" : "connecting");
    this.transport = await this.transportFactory(this.room, (s) => this.onSignal(s));
    if (this.closed) {
      await this.transport.close();
      return;
    }
    if (this.role === "guest") this.retryJoin();
  }

  /** Teşhis ve test için: bağlantının o anki durumu. */
  get connectionState(): RTCPeerConnectionState | "none" {
    return this.pc?.connectionState ?? "none";
  }

  /** Test için: terapist tarafında yeni ağ yolu aramasını hemen başlatır. */
  async forceIceRestart(): Promise<void> {
    await this.restartIce();
  }

  /** Kamera/mikrofon akışı değiştiğinde (ör. kamera kapatılıp açıldığında) iz güncellenir. */
  async replaceTrack(kind: "audio" | "video", track: MediaStreamTrack | null, strict = false) {
    if (!this.pc) return;
    try {
      const sender = this.negotiated.get(kind);
      if (!sender) throw new Error("Medya kanalı bulunamadı.");
      await sender.replaceTrack(track);
    } catch (error) {
      if (strict) throw error;
      this.h.onMediaError?.("Ses veya görüntü aktarılamadı. Cihazınızı yeniden seçin.");
    }
  }

  /**
   * Giden görüntünün kodlama ayarları. Ekran paylaşımında yazı net kalsın diye çözünürlük
   * korunur ve bit hızı yükseltilir (kare hızı düşebilir); kamerada denge tercih edilir.
   */
  /** Kamera görüntüsünün kalite seçimi; bağlantı kuruluysa hemen uygulanır. */
  async setQuality(quality: QualityPreset): Promise<void> {
    this.quality = quality;
    await this.setVideoProfile(this.videoProfile);
  }

  async setVideoProfile(profile: "camera" | "screen"): Promise<void> {
    this.videoProfile = profile;
    const sender = this.pc?.getSenders().find((s) => s.track?.kind === "video");
    if (!sender) return;
    const p = sender.getParameters();
    const enc = p.encodings?.[0];
    if (!enc) return; // Henüz müzakere edilmemiş; kodlama listesi eklenemez.
    // Tavan değerler: bağlantı elvermezse tarayıcı kendiliğinden daha düşüğe iner.
    const cam = CAMERA_QUALITY[this.quality];
    enc.maxBitrate = profile === "screen" ? 3_000_000 : cam.bitrate;
    enc.maxFramerate = profile === "screen" ? 15 : cam.fps;
    enc.scaleResolutionDownBy = profile === "screen" ? 1 : cam.scale;
    // Kamera: bağlantı daralınca kare hızı korunur, çözünürlük düşer (takılma yerine yumuşak görüntü).
    p.degradationPreference = profile === "screen" ? "maintain-resolution" : "maintain-framerate";
    await sender.setParameters(p).catch(() => {});
  }

  /** Mesajı veri kanalından gönderir; kanal açık değilse `false` döner. */
  sendMessage(m: ChannelMessage): boolean {
    const ch = m.type.startsWith("board_") && this.live?.readyState === "open" ? this.live : this.dc;
    if (ch?.readyState !== "open") return false;
    ch.send(JSON.stringify(m));
    return true;
  }

  /**
   * Büyük aktarımlar için: kanal tamponu dolunca boşalmasını bekleyerek gönderir.
   * Kanal kapanırsa veya yeniden kurulursa `false` döner.
   */
  async sendBuffered(m: ChannelMessage): Promise<boolean> {
    const dc = this.dc;
    if (dc?.readyState !== "open") return false;
    if (dc.bufferedAmount > 1024 * 1024) {
      dc.bufferedAmountLowThreshold = 256 * 1024;
      await new Promise<void>((resolve) => {
        const done = () => {
          dc.removeEventListener("bufferedamountlow", done);
          dc.removeEventListener("close", done);
          resolve();
        };
        dc.addEventListener("bufferedamountlow", done);
        dc.addEventListener("close", done);
      });
    }
    if (dc !== this.dc || dc.readyState !== "open") return false;
    dc.send(JSON.stringify(m));
    return true;
  }

  async hangup(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopJoining();
    this.send({ kind: "bye" });
    this.teardownPeer();
    await this.transport?.close();
    this.transport = null;
    if (this.role === "host" && this.transportFactory === supabaseTransport) await endRoom(this.room).catch(() => {});
    this.h.onState("ended");
  }

  // ── iç işlemler ──

  private send(s: Signal) {
    this.transport?.send(s);
  }

  private clearRecovery() {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.recoveryTimer = null;
    this.rebuildTimer = null;
  }

  /**
   * Terapist tarafı: mevcut bağlantıyı koruyarak yeni ağ yolu arar (ICE restart). Veri kanalı ve
   * medya izleri yerinde kalır; danışan aynı bağlantı üzerinde yanıtlar. Bağlantı dönene kadar
   * belirli aralıklarla tekrarlanır.
   */
  private async restartIce() {
    const pc = this.pc;
    if (this.role !== "host" || !pc || this.closed) return;
    if (pc.signalingState === "stable") {
      await pc.setLocalDescription(await pc.createOffer({ iceRestart: true }));
      this.send({ kind: "offer", sdp: pc.localDescription!.toJSON(), restart: true });
    } else if (pc.signalingState === "have-local-offer" && pc.localDescription) {
      this.send({ kind: "offer", sdp: pc.localDescription.toJSON(), restart: true });
    }
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(() => {
      if (this.pc === pc && pc.connectionState !== "connected") this.restartIce().catch(() => {});
    }, RESTART_RETRY_MS);
  }

  /** Bağlantı kurulunca gönderim önceliklerini ayarlar: ses önce, görüntü profiline göre. */
  private async applySenderPreferences() {
    const audio = this.pc?.getSenders().find((s) => s.track?.kind === "audio");
    if (audio) {
      const p = audio.getParameters();
      const enc = p.encodings?.[0];
      if (enc) {
        // Bant daraldığında konuşma görüntüden önce gelsin.
        enc.maxBitrate = 128_000; // yüksek kaliteli konuşma/müzik (Opus varsayılanı ~32 kbps)
        enc.priority = "high";
        enc.networkPriority = "high";
        await audio.setParameters(p).catch(() => {});
      }
    }
    await this.setVideoProfile(this.videoProfile);
  }

  private onConnectionState(pc: RTCPeerConnection) {
    if (this.pc !== pc || this.closed) return;
    const st = pc.connectionState;
    if (st === "connected") {
      this.stopJoining();
      this.clearRecovery();
      this.h.onState("connected");
      this.applySenderPreferences().catch(() => {});
      return;
    }
    if (st !== "disconnected" && st !== "failed") return;
    this.h.onState("reconnecting");
    if (this.role === "host") {
      // Kısa kopmalar kendiliğinden düzelir; düzelmezse yeni ağ yolu ara.
      if (st === "failed") this.restartIce().catch(() => {});
      else if (!this.recoveryTimer) {
        this.recoveryTimer = setTimeout(() => {
          this.recoveryTimer = null;
          if (this.pc === pc && pc.connectionState !== "connected") this.restartIce().catch(() => {});
        }, RESTART_AFTER_MS);
      }
    } else if (!this.rebuildTimer) {
      // Danışan: terapistin yeni yol araması işe yaramazsa bağlantının baştan kurulmasını iste.
      this.rebuildTimer = setTimeout(() => {
        this.rebuildTimer = null;
        if (this.pc === pc && pc.connectionState !== "connected") this.retryJoin();
      }, GUEST_REBUILD_AFTER_MS);
    }
  }

  private async onSignal(s: Signal) {
    if (this.closed) return;
    try {
      switch (s.kind) {
        case "hello":
          if (this.role !== "host") return;
          // Gecikmiş tekrarlar çalışan bağlantıyı bozmamalı.
          if (s.attempt && s.attempt === this.attempt && this.pc?.connectionState === "connected") return;
          if (s.attempt && this.retired.has(s.attempt)) return;
          if (this.attempt && this.attempt !== s.attempt) this.retired.add(this.attempt);
          this.attempt = s.attempt ?? "";
          // Danışan (yeniden) katıldı: yeni bağlantı kur.
          this.teardownPeer();
          this.send({ kind: "config", iceServers: this.iceServers });
          await this.createPeer();
          this.dc = this.pc!.createDataChannel("control");
          this.wireDataChannel(this.dc);
          this.live = this.pc!.createDataChannel("live");
          this.wireDataChannel(this.live);
          await this.pc!.setLocalDescription(await this.pc!.createOffer());
          this.send({ kind: "offer", sdp: this.pc!.localDescription!.toJSON() });
          this.h.onState("connecting");
          break;
        case "config":
          if (this.role !== "guest") return;
          this.iceServers = s.iceServers;
          this.h.onIceConfig?.(s.iceServers);
          break;
        case "offer":
          if (this.role !== "guest") return;
          if (s.restart && this.pc && this.pc.signalingState === "stable") {
            // Yeni ağ yolu: bağlantıyı yıkmadan yanıtla (veri kanalı ve medya korunur).
            await this.pc.setRemoteDescription(s.sdp);
            await this.flushIce();
            await this.pc.setLocalDescription(await this.pc.createAnswer());
            this.send({ kind: "answer", sdp: this.pc.localDescription!.toJSON() });
            break;
          }
          this.teardownPeer();
          await this.createPeer();
          await this.pc!.setRemoteDescription(s.sdp);
          // Yan?t veren taraf, teklifteki g?r?nt? kanal?n? kullanmal?.
          if (!this.negotiated.has("video")) {
            const slot = this.pc!.getTransceivers().find(t => t.receiver.track.kind === "video");
            if (slot) {
              slot.direction = "sendrecv";
              slot.sender.setStreams(this.localStream);
              this.negotiated.set("video", slot.sender);
            }
          }
          await this.flushIce();
          await this.pc!.setLocalDescription(await this.pc!.createAnswer());
          this.send({ kind: "answer", sdp: this.pc!.localDescription!.toJSON() });
          break;
        case "answer":
          if (this.role !== "host" || !this.pc) return;
          await this.pc.setRemoteDescription(s.sdp);
          await this.flushIce();
          break;
        case "ice":
          if (this.pc?.remoteDescription) await this.pc.addIceCandidate(s.candidate).catch(() => {});
          else this.pendingIce.push(s.candidate);
          break;
        case "bye":
          this.stopJoining();
          this.teardownPeer();
          if (this.role === "host") this.h.onState("waiting");
          else {
            this.closed = true;
            void this.transport?.close().catch(() => {});
            this.transport = null;
            this.h.onState("ended");
          }
          break;
      }
    } catch (e) {
      console.error("signal error", e);
      this.h.onState("failed");
    }
  }

  private async flushIce() {
    const list = this.pendingIce.splice(0);
    for (const c of list) await this.pc!.addIceCandidate(c).catch(() => {});
  }

  private async createPeer() {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers, bundlePolicy: "max-bundle" });
    this.pc = pc;
    for (const t of this.localStream.getTracks()) {
      this.negotiated.set(t.kind, pc.addTrack(t, this.localStream));
    }
    if (this.role === "host" && !this.negotiated.has("video")) {
      const slot = pc.addTransceiver("video", { direction: "sendrecv", streams: [this.localStream] });
      this.negotiated.set("video", slot.sender);
    }
    // H.264 zorlaması kaldırıldı: dar bağlantıda donanım kodlayıcı hedef bit hızını aşıp
    // ses/görüntüyü geciktirdi (10 Kas 2026 denemesi). Tarayıcının kendi kodek sırası kullanılır.
    pc.onicecandidate = (e) => e.candidate && this.send({ kind: "ice", candidate: e.candidate.toJSON() });
    pc.ontrack = (e) => {
      // Canlı konuşma: oynatma tamponu olabilecek en küçük değerde tutulur (tarayıcı ağdaki
      // dalgalanmaya göre gerekeni yine ekler); varsayılan, gecikmeyi büyütebiliyor.
      try {
        (e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null }).jitterBufferTarget = 0;
      } catch {
        /* desteklenmiyorsa varsayılan kalır */
      }
      this.h.onRemoteStream(e.streams[0] ?? new MediaStream([e.track]));
    };
    pc.ondatachannel = (e) => {
      if (e.channel.label === "live") this.live = e.channel;
      else this.dc = e.channel;
      this.wireDataChannel(e.channel);
    };
    pc.onconnectionstatechange = () => this.onConnectionState(pc);
    this.lastLoss = { lost: 0, received: 0 };
    this.lastBytes = { sent: 0, received: 0, at: 0 };
    this.statsTimer = setInterval(() => this.collectStats(), 2000);
  }

  private wireDataChannel(dc: RTCDataChannel) {
    dc.onmessage = (e) => {
      const m = parseChannelMessage(e.data);
      if (m) this.h.onMessage?.(m);
    };
  }

  private teardownPeer() {
    this.clearRecovery();
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.dc?.close();
    this.dc = null;
    this.live?.close();
    this.live = null;
    this.negotiated.clear();
    this.pc?.close();
    this.pc = null;
    this.pendingIce = [];
    this.h.onRemoteStream(null);
  }

  private async collectStats() {
    if (!this.pc || !this.h.onStats) return;
    const report = await this.pc.getStats();
    let route: CallStats["route"] = "unknown";
    let rtt: number | null = null;
    let available: number | null = null;
    let lost = 0;
    let received = 0;
    let out: any = null;
    let inc: any = null;
    let incAudio: any = null;
    // Ortalama tampon gecikmesi (ms): toplam gecikme / oynatılan örnek sayısı.
    const bufferMs = (r: any) =>
      r?.jitterBufferEmittedCount > 0 ? Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000) : null;
    const byId = new Map<string, any>();
    report.forEach((r: any) => byId.set(r.id, r));
    report.forEach((r: any) => {
      if (r.type === "candidate-pair" && r.state === "succeeded" && (r.nominated || r.selected)) {
        const local = byId.get(r.localCandidateId);
        const remote = byId.get(r.remoteCandidateId);
        route = local?.candidateType === "relay" || remote?.candidateType === "relay" ? "turn" : "p2p";
        if (typeof r.currentRoundTripTime === "number") rtt = Math.round(r.currentRoundTripTime * 1000);
        if (typeof r.availableOutgoingBitrate === "number") available = Math.round(r.availableOutgoingBitrate / 1000);
      }
      if (r.type === "inbound-rtp" && !r.isRemote) {
        lost += r.packetsLost ?? 0;
        received += r.packetsReceived ?? 0;
        if (r.kind === "video") inc = r;
        if (r.kind === "audio") incAudio = r;
      }
      if (r.type === "outbound-rtp" && r.kind === "video" && (!out || (r.frameWidth ?? 0) > (out.frameWidth ?? 0))) out = r;
    });
    const dLost = lost - this.lastLoss.lost;
    const dRecv = received - this.lastLoss.received;
    this.lastLoss = { lost, received };
    const loss = dLost + dRecv > 0 ? Math.max(0, (dLost / (dLost + dRecv)) * 100) : null;

    // Bit hızı: iki ölçüm arasındaki bayt farkından.
    const now = performance.now();
    const sent = out?.bytesSent ?? 0;
    const recv = inc?.bytesReceived ?? 0;
    const dt = this.lastBytes.at ? (now - this.lastBytes.at) / 1000 : 0;
    const kbps = (d: number) => (dt > 0 && d >= 0 ? Math.round((d * 8) / 1000 / dt) : null);
    const outKbps = kbps(sent - this.lastBytes.sent);
    const inKbps = kbps(recv - this.lastBytes.received);
    this.lastBytes = { sent, received: recv, at: now };

    this.h.onStats({
      route,
      rttMs: rtt,
      packetLossPct: loss,
      availableKbps: available,
      outgoing: out ? {
        width: out.frameWidth ?? null,
        height: out.frameHeight ?? null,
        fps: out.framesPerSecond != null ? Math.round(out.framesPerSecond) : null,
        kbps: outKbps,
        limitation: out.qualityLimitationReason ?? null,
        codec: byId.get(out.codecId)?.mimeType?.replace("video/", "") ?? null,
      } : undefined,
      incoming: inc ? {
        width: inc.frameWidth ?? null,
        height: inc.frameHeight ?? null,
        fps: inc.framesPerSecond != null ? Math.round(inc.framesPerSecond) : null,
        kbps: inKbps,
        bufferMs: bufferMs(inc),
        dropped: inc.framesDropped ?? null,
      } : undefined,
      audioBufferMs: bufferMs(incAudio),
    });
  }
}

// ───────────────────────────── Medya ─────────────────────────────

type VoiceConstraints = MediaTrackConstraints & { voiceIsolation?: boolean };

/**
 * Mikrofon ayarları: yankı/gürültü bastırma ve otomatik ses seviyesi; destekleyen cihazlarda
 * ayrıca ses yalıtımı (klavye ve arka plan seslerini konuşmadan ayırır).
 */
function voiceConstraints(): VoiceConstraints {
  const audio: VoiceConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: { ideal: 48000 } };
  const supported = navigator.mediaDevices.getSupportedConstraints() as Record<string, boolean | undefined>;
  if (supported.voiceIsolation) audio.voiceIsolation = true;
  return audio;
}

/** Mikrofonda o an etkin olan ses işleme (bilgi penceresi için). */
export function audioProcessing(stream: MediaStream | null): { noiseSuppression: boolean; echoCancellation: boolean; voiceIsolation: boolean } | null {
  const track = stream?.getAudioTracks()[0];
  if (!track) return null;
  const s = track.getSettings() as MediaTrackSettings & { voiceIsolation?: boolean };
  return { noiseSuppression: !!s.noiseSuppression, echoCancellation: !!s.echoCancellation, voiceIsolation: !!s.voiceIsolation };
}

const VIDEO_IDEAL = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } };

export interface DeviceInfo { id: string; label: string }
export interface DeviceLists { mics: DeviceInfo[]; speakers: DeviceInfo[]; cams: DeviceInfo[] }

/** Takılı mikrofon, hoparlör ve kameraları listeler (izin verildikten sonra adları görünür). */
export async function listDevices(): Promise<DeviceLists> {
  const all = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.deviceId);
  const pick = (kind: MediaDeviceKind, fallback: string): DeviceInfo[] =>
    all.filter((d) => d.kind === kind).map((d, i) => ({ id: d.deviceId, label: d.label || `${fallback} ${i + 1}` }));
  return { mics: pick("audioinput", "Mikrofon"), speakers: pick("audiooutput", "Hoparlör"), cams: pick("videoinput", "Kamera") };
}

/** Çıkış cihazı seçimi (setSinkId) bu tarayıcıda var mı? Telefonlarda genellikle yoktur. */
export function outputSelectable(): boolean {
  return typeof HTMLMediaElement !== "undefined" && "setSinkId" in HTMLMediaElement.prototype;
}

/** Belirli bir mikrofon ya da kameradan yeni bir iz açar. */
export async function openInputTrack(kind: "audio" | "video", deviceId: string): Promise<MediaStreamTrack> {
  const s = await navigator.mediaDevices.getUserMedia(
    kind === "audio"
      ? { audio: { ...voiceConstraints(), deviceId: deviceId ? { exact: deviceId } : undefined } }
      : { video: { ...VIDEO_IDEAL, deviceId: deviceId ? { exact: deviceId } : undefined } },
  );
  return (kind === "audio" ? s.getAudioTracks() : s.getVideoTracks())[0]!;
}

/** Medya öğesinin sesini seçilen hoparlöre yönlendirir (destek yoksa sessizce geçer). */
export function applySink(el: HTMLMediaElement | null, deviceId: string) {
  const m = el as (HTMLMediaElement & { setSinkId?: (id: string) => Promise<void> }) | null;
  if (m?.setSinkId && deviceId) void m.setSinkId(deviceId).catch(() => {});
}

export async function getLocalMedia(audioOnly = false): Promise<MediaStream> {
  try {
    return await navigator.mediaDevices.getUserMedia({
      video: audioOnly ? false : VIDEO_IDEAL,
      audio: voiceConstraints(),
    });
  } catch (e: any) {
    if (audioOnly) throw new Error("Mikrofon açılamadı. İzni ve cihazı kontrol edin.");
    if (e?.name === "NotAllowedError") throw new Error("Kamera veya mikrofon izni reddedildi.");
    if (e?.name === "NotFoundError") {
      // Kamera yoksa yalnızca ses dene.
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: voiceConstraints() });
      } catch {
        throw new Error("Kamera veya mikrofon bulunamadı.");
      }
    }
    throw new Error("Kamera/mikrofon açılamadı.");
  }
}

/** Önce karşı tarafa aktar, ardından eski cihazı serbest bırak. */
export async function commitInput(stream: MediaStream, track: MediaStreamTrack, call?: Call | null) {
  const previous = stream.getTracks().find(t => t.kind === track.kind);
  try {
    await call?.replaceTrack(track.kind as "audio" | "video", track, true);
  } catch {
    track.stop();
    throw new Error("Cihaz değiştirilemedi. Önceki aygıtı kontrol edin.");
  }
  if (previous) {
    stream.removeTrack(previous);
    previous.stop();
  }
  stream.addTrack(track);
}
