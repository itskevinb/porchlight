import { useEffect, useState } from "react";

// Privacy zones (a neighbour's window) drawn solid black over a camera picture: live video, snapshot tiles and
// recordings. This is an overlay only: the stream, the go2rtc frames and the recording segments themselves are not
// masked (clips, snapshots and close-ups are, on the server). The SVG uses the picture's own size as its viewBox and
// the same fit as the picture (cover = slice, contain = meet), so the polygons land where object-fit puts the pixels.
// Until the picture's size is known the whole area stays black: never a frame with the window showing.

export type Polygon = [number, number][];

export function PrivacyMask({ polygons, width, height, fit }: { polygons?: Polygon[]; width: number; height: number; fit: "cover" | "contain" }) {
  if (!polygons?.length) return null;
  if (!width || !height) return <div className="privacy-mask privacy-wait" aria-hidden="true" />;
  const grow = Math.max(2, Math.round(width / 400)); // a stroke grows every polygon a little: no sliver at the edge
  return (
    <svg
      className="privacy-mask"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio={fit === "cover" ? "xMidYMid slice" : "xMidYMid meet"}
      aria-hidden="true"
      data-privacy={polygons.length}
    >
      {polygons.map((p, i) => (
        <polygon key={i} points={p.map(([x, y]) => `${x * width},${y * height}`).join(" ")} fill="#000" stroke="#000" strokeWidth={grow} strokeLinejoin="round" />
      ))}
    </svg>
  );
}

/** A video element's picture size, following it as the stream changes (0 × 0 until known). */
export function useVideoSize(video: HTMLVideoElement | null): [number, number] {
  const [size, setSize] = useState<[number, number]>([0, 0]);
  useEffect(() => {
    if (!video) return setSize([0, 0]);
    // a reload (a seek in a recording) reads 0 × 0 for a moment: keep the size we know, the camera hasn't changed
    const read = () =>
      video.videoWidth > 0 &&
      setSize((s) => (s[0] === video.videoWidth && s[1] === video.videoHeight ? s : [video.videoWidth, video.videoHeight]));
    read();
    for (const e of ["loadedmetadata", "resize", "playing"]) video.addEventListener(e, read);
    return () => {
      for (const e of ["loadedmetadata", "resize", "playing"]) video.removeEventListener(e, read);
    };
  }, [video]);
  return size;
}
