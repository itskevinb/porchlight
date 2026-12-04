// hls.js reports playlist/segment failures (a 401 after the session ended, a 404/500 from /vod, a demux error) through
// its own ERROR event, never the <video>'s. Fatal ones are tried again once per kind for each playlist, then the
// player says it can't play (WEB-3: it used to spin forever).

export type HlsStep = "ignore" | "reload" | "recover" | "fail";

/** What to do with an hls.js error. `tried` remembers the kinds already retried for this playlist. */
export function hlsStep(d: { fatal: boolean; type: string }, tried: Set<string>): HlsStep {
  if (!d.fatal) return "ignore"; // hls.js retries these itself
  const step: HlsStep = d.type === "networkError" ? "reload" : d.type === "mediaError" ? "recover" : "fail";
  if (step === "fail" || tried.has(d.type)) return "fail";
  tried.add(d.type);
  return step;
}
