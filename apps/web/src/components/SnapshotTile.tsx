import { useEffect, useState } from "react";
import { PrivacyMask, type Polygon } from "./PrivacyMask";

// A camera tile as a still frame, fetched again every few seconds while the app is on screen (Now page, Snapshots or
// Auto away from home). Each frame loads off screen and replaces the old one only once it's complete, so the tile never
// flashes empty; the next request waits for the last one to finish, so a slow network doesn't stack them up. go2rtc
// sizes the frame (w=640: sharp on a phone tile; 18-30 KB on the reference install 2026-10-20 vs 42-90 KB full size). go2rtc waits
// for the next keyframe, so a frame takes ~0.4 s (back yard) to ~4 s (wall panels) to arrive.

const WIDTH = 640;
const GIVE_UP_MS = 15_000; // a frame request that neither loads nor fails (a half-open socket) froze the tile (WEB-12)

export function SnapshotTile({ stream, label, everySec, privacy }: { stream: string; label: string; everySec: number; privacy?: Polygon[] }) {
  const [src, setSrc] = useState<string | null>(null);
  const [size, setSize] = useState<[number, number]>([0, 0]); // the frame's own size, for the privacy overlay
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let timer = 0;
    let n = 0;
    let loading = false; // one frame on its way at a time, even when the app comes back mid-download
    let stall = 0;
    const next = () => {
      clearTimeout(timer);
      if (cancelled || loading || document.hidden) return;
      loading = true;
      const url = `/go2rtc/api/frame.jpeg?src=${encodeURIComponent(stream)}&w=${WIDTH}&n=${Date.now().toString(36)}${n++}`;
      const img = new Image();
      const done = () => {
        loading = false;
        clearTimeout(stall);
      };
      stall = window.setTimeout(() => {
        img.onload = img.onerror = null;
        img.src = "";
        done();
        if (!cancelled) timer = window.setTimeout(next, everySec * 1000);
      }, GIVE_UP_MS);
      img.onload = () => {
        done();
        if (cancelled) return;
        setSize([img.naturalWidth, img.naturalHeight]);
        setSrc(url);
        setFailed(false);
        timer = window.setTimeout(next, everySec * 1000);
      };
      img.onerror = () => {
        done();
        if (cancelled) return;
        setFailed(true);
        timer = window.setTimeout(next, Math.max(everySec, 5) * 1000);
      };
      img.src = url;
    };
    const onVisible = () => !document.hidden && next();
    next();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(stall);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [stream, everySec]);

  return (
    <div className="live live-cover" aria-label={label} role="img">
      {src && <img className="snapshot" src={src} alt="" />}
      <PrivacyMask polygons={privacy} width={size[0]} height={size[1]} fit="cover" />
      {!src && !failed && <div className="live-overlay"><span className="spinner" aria-label="Loading" /></div>}
      {!src && failed && <div className="live-overlay"><span>Can't reach this camera</span></div>}
    </div>
  );
}
