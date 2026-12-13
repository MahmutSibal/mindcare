import { useEffect, useRef, useState, type RefObject } from "react";

export function usePlayback(ref: RefObject<HTMLVideoElement | null>, stream: MediaStream | null, muted?: boolean) {
  const [blocked, setBlocked] = useState(false);
  useEffect(() => {
    const el = ref.current;
    setBlocked(false);
    if (!el || !stream || muted) return;
    let active = true;
    const play = () => {
      if (!document.hidden && el.paused) void el.play().catch(() => {
        if (active && el.paused) setBlocked(true);
      });
    };
    const started = () => setBlocked(false);
    const paused = () => { if (!document.hidden) setBlocked(true); };
    el.addEventListener("playing", started);
    el.addEventListener("pause", paused);
    document.addEventListener("visibilitychange", play);
    window.addEventListener("pageshow", play);
    play();
    return () => {
      active = false;
      el.removeEventListener("playing", started);
      el.removeEventListener("pause", paused);
      document.removeEventListener("visibilitychange", play);
      window.removeEventListener("pageshow", play);
    };
  }, [ref, stream, muted]);
  return blocked ? () => { void ref.current?.play().catch(() => setBlocked(true)); } : null;
}

export function useInputRecovery(stream: MediaStream | null, mic: boolean, camera: boolean,
  change: (kind: "audio" | "video", id: string) => Promise<void>) {
  const [interrupted, setInterrupted] = useState(false);
  const busy = useRef(false);
  const missing = () => (["audio", "video"] as const).filter(kind =>
    (kind === "audio" ? mic : camera) &&
    !stream?.getTracks().some(t => t.kind === kind && t.readyState === "live" && !t.muted));
  useEffect(() => {
    if (!stream) { setInterrupted(false); return; }
    const check = () => setInterrupted(!document.hidden && missing().length > 0);
    check();
    let lock: WakeLockSentinel | undefined;
    let active = true;
    const keepAwake = async () => {
      if (document.hidden || !navigator.wakeLock || (lock && !lock.released)) return;
      const next = await navigator.wakeLock.request("screen").catch(() => undefined);
      if (!active) void next?.release();
      else lock = next;
    };
    void keepAwake();
    document.addEventListener("visibilitychange", keepAwake);
    const timer = setInterval(check, 2000);
    document.addEventListener("visibilitychange", check);
    navigator.mediaDevices?.addEventListener("devicechange", check);
    return () => {
      active = false;
      void lock?.release();
      document.removeEventListener("visibilitychange", keepAwake);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      navigator.mediaDevices?.removeEventListener("devicechange", check);
    };
  }, [stream, mic, camera]);
  return interrupted ? async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      for (const kind of missing()) {
        try { await change(kind, ""); } catch { /* İzin geri gelince yeniden denenebilir. */ }
      }
      setInterrupted(missing().length > 0);
    } finally { busy.current = false; }
  } : null;
}
