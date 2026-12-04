// iOS 26 home-screen web apps (viewport-fit=cover + black-translucent status bar) get a layout viewport one top
// safe-area short of the screen, so `position: fixed; bottom: 0` (the tab bar) floats ~60 pt above the bottom edge.
// Standalone has no browser chrome, so the window should be exactly the screen: measure the shortfall and publish it
// as --viewport-gap for the tab bar to drop by. It's 0 everywhere else, and goes back to 0 if WebKit fixes this.

/**
 * How far to move the tab bar down (CSS px) so its bottom edge lands on the screen's bottom edge.
 *
 * iOS 26/27 home-screen apps can't be trusted to place `position: fixed; bottom: 0` at the bottom: on a real iPhone
 * (iOS 27.2, 2026-10-17) the window starts 62 short of the 956 screen (bar floats 62 up), then after a page change
 * the window becomes the full 956 with the view shifted 38, and the same correction put the bar 24 below the edge. So
 * instead of predicting iOS, measure: in a standalone app the bar's rect is in screen coordinates (both states), and
 * the correction is whatever closes the distance between its bottom and the screen's. 0 when nothing is wrong.
 */
export function barCorrection(current: number, barBottom: number, screenBottom: number): number {
  const next = Math.round(current + (screenBottom - barBottom));
  return Math.min(120, Math.max(0, next)); // never pull it above its own place, never drop it absurdly far
}

function standalone(): boolean {
  try {
    return (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia("(display-mode: standalone)").matches;
  } catch {
    return false;
  }
}

export function watchViewportGap() {
  if (!standalone()) return;
  let gap = 0;
  const fix = () => {
    const bar = document.querySelector(".tabbar");
    if (!bar) return;
    const screenBottom = innerHeight >= innerWidth ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
    const next = barCorrection(gap, bar.getBoundingClientRect().bottom, screenBottom);
    if (Math.abs(next - gap) < 1) return;
    gap = next;
    document.documentElement.style.setProperty("--viewport-gap", `${gap}px`);
  };
  const soon = () => requestAnimationFrame(fix);
  addEventListener("resize", soon);
  addEventListener("scroll", soon, { passive: true });
  addEventListener("popstate", soon);
  window.visualViewport?.addEventListener("resize", soon);
  window.visualViewport?.addEventListener("scroll", soon);
  addEventListener("orientationchange", () => setTimeout(fix, 300));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && setTimeout(fix, 300));
  // iOS changes the window without always telling us (the page change above): check once a second, one rect read
  setInterval(() => document.visibilityState === "visible" && fix(), 1000);
  setTimeout(fix, 100);
}
