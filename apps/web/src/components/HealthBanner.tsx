import { useData } from "../api";
import { cameraHealth, HEALTH_LABEL, needsLook } from "../health";
import { Link } from "../router";

// Now page: one line when a camera needs a look (offline, covered, blurry, moved, lost), tapping to Camera health.
// Nothing at all while every camera is fine, dark or unknown.
export function HealthBanner() {
  const h = useData("cameraHealth", cameraHealth.list, 60_000).data;
  const bad = (h?.cameras ?? []).filter((c) => needsLook(c.state));
  if (!bad.length) return null;
  const text = bad.length === 1 ? `${bad[0].name}: ${HEALTH_LABEL[bad[0].state].toLowerCase()}` : `${bad.length} cameras need a look`;
  return (
    <Link href="/settings/health" className="settings-banner error health-banner" aria-label={`Camera health: ${text}`}>
      {text}
    </Link>
  );
}
