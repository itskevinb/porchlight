// A few Prometheus metrics for the app itself (Prometheus scrapes /metrics). Hand-rolled: a handful
// of counters and gauges doesn't need a client library.

type Labels = Record<string, string>;
const key = (l: Labels) =>
  Object.keys(l)
    .sort()
    .map((k) => `${k}="${l[k].replace(/["\\\n]/g, "_")}"`)
    .join(",");

class Family {
  values = new Map<string, number>();
  constructor(readonly name: string, readonly type: "counter" | "gauge", readonly help: string, results: string[] = []) {
    // A labelled counter only appears after its first inc(), at 1, and increase() over one sample is 0: an alert on
    // increase(...{result="failed"}) would miss the first failure after every app start (TEST-5). So the results the
    // alert rules read start at 0.
    for (const result of results) this.values.set(key({ result }), 0);
  }
  inc(labels: Labels = {}, by = 1) {
    const k = key(labels);
    this.values.set(k, (this.values.get(k) ?? 0) + by);
  }
  set(labels: Labels, v: number) {
    this.values.set(key(labels), v);
  }
  /** No sample at all (a gauge an alert must not read while its feature is off). */
  delete(labels: Labels = {}) {
    this.values.delete(key(labels));
  }
}

const families: Family[] = [];
const fam = (name: string, type: "counter" | "gauge", help: string, results?: string[]) => {
  const f = new Family(name, type, help, results);
  families.push(f);
  return f;
};

export const metrics = {
  visionAttempts: fam("porchlight_vision_attempts_total", "counter", "Picture checks by task, provider and result"),
  verifierChecks: fam("porchlight_verifier_checks_total", "counter", "Camera checks by result (verified, hushed, unsure, failed, retry)", [
    "verified", "hushed", "unsure", "failed", "retry",
  ]), // PorchlightVerifierFailing
  verifierLastSuccess: fam("porchlight_verifier_last_success_timestamp_seconds", "gauge", "When a camera check last succeeded"),
  verifierUnchecked: fam("porchlight_verifier_unchecked_total", "counter", "Alert moments vision couldn't check, so nothing was pushed (reason: no_snapshot, failed)"),
  claudeModelUnknown: fam("porchlight_claude_model_unknown", "gauge", "1 when a configured Claude model name doesn't exist at Anthropic (checked at start; every check on it fails)"), // PorchlightClaudeModelUnknown
  verifierBudgetWaiting: fam("porchlight_verifier_budget_waiting", "gauge", "Moments waiting because the hourly Claude budget is spent (0 = not spent)"),
  pushStoreBroken: fam("porchlight_push_store_broken", "gauge", "1 when push.json couldn't be read and pushes are off (the file is left as it was)"),
  notifications: fam("porchlight_notifications_total", "counter", "Phone pushes by result (sent, failed, nobody = no device wanted it, retry = a failed send that will be tried again)", ["sent", "failed"]), // PorchlightNotifyFailing
  asks: fam("porchlight_ask_total", "counter", "Ask questions by result (answered, failed, limited)"),
  searches: fam("porchlight_search_requests_total", "counter", "Visual searches by result (answered, failed)"),
  deliveries: fam("porchlight_delivery_checks_total", "counter", "Delivery checks by result (left, taken, nothing, failed; evening package checks: reminder_there, reminder_gone)"),
  packageFrames: fam("porchlight_package_frames_total", "counter", "Package pictures kept for a package detector later, by result (saved, no_recording, failed, low_disk)", [
    "saved",
  ]),
  offsiteUploads: fam("porchlight_offsite_uploads_total", "counter", "Off-site clip parts by result (uploaded, failed, no_recording, cut_retry, cut_failed, hidden after keepDays, hide_failed)", [
    "uploaded", "failed",
  ]), // PorchlightOffsiteFailing
  offsiteBytes: fam("porchlight_offsite_bytes_total", "counter", "Bytes of clips copied off-site"),
  offsiteLastSuccess: fam("porchlight_offsite_last_success_timestamp_seconds", "gauge", "When a clip part was last copied off-site (at start: the newest copy in offsite.json, else the start)"),
  offsiteLastPass: fam("porchlight_offsite_last_pass_timestamp_seconds", "gauge", "When an off-site pass (uploads and hides) last finished"),
  offsitePending: fam("porchlight_offsite_pending", "gauge", "Important moments of the last day not fully copied off-site yet (incl. ones still being recorded)"),
  offsiteOldestPending: fam("porchlight_offsite_oldest_pending_seconds", "gauge", "How long the oldest recorded part that should be off-site has waited (0 = none waiting)"), // PorchlightOffsiteBehind
  eraseOldest: fam("porchlight_erase_oldest_seconds", "gauge", "Age of the oldest deleted moment whose footage is still waiting to be erased (0 = none)"),
  eraseRefused: fam("porchlight_erase_refused", "gauge", "Erase requests the eraser refused (their footage wasn't erased)"),
  offsiteEnabled: fam("porchlight_offsite_enabled", "gauge", "1 when off-site copies are on"),
  offsiteStartFailed: fam("porchlight_offsite_start_failed", "gauge", "1 when off-site copies are set up (config + key) but couldn't start: B2 refused or unreachable, an unreadable offsite.json, a key without writeFiles, no bucket"), // PorchlightOffsiteStartFailed
  audit: fam("porchlight_audit_events_total", "counter", "Audit log events by result (written, dropped = past the day's size cap, failed)", ["written", "dropped", "failed"]),
  presenceChanges: fam("porchlight_presence_changes_total", "counter", "Presence turning on or off per camera and kind (presence.ts: person, vehicle, animal, activity)"),
  mqttConnected: fam("porchlight_mqtt_connected", "gauge", "1 while connected to the MQTT broker for Home Assistant, 0 while not (absent while that link is off)"), // PorchlightMqttDown
  mqttPublished: fam("porchlight_mqtt_published_total", "counter", "MQTT messages by result (sent; dropped = not connected or the socket is backed up)", ["sent", "dropped"]),
  apiRequests: fam("porchlight_api_requests_total", "counter", "/api/v1 requests by result (ok, unknown_key, refused = scope, camera or network, limited)", ["ok", "unknown_key", "refused", "limited"]),
  doorbellRings: fam("porchlight_doorbell_rings_total", "counter", "Doorbell rings by result (rung, too_fast = 429, failed) and status (202, 2xx, 401, 403, 429, 502, 503, other, timeout, network)"),
  cameraHealth: fam("porchlight_camera_health", "gauge", "1 on each camera's current health state (health.ts: ok, offline, covered, dark, blurry, moved, lost, unknown), 0 on the others"),
};

// Include the first failure after startup in increase(), even on a quiet camera.
for (const task of ["verification", "match", "delivery", "reminder"]) {
  for (const provider of ["sol", "claude"]) {
    for (const result of ["ok", "failed", "timeout"]) metrics.visionAttempts.inc({ task, provider, result }, 0);
  }
  metrics.visionAttempts.inc({ task, provider: "sol", result: "unavailable" }, 0);
  if (task === "verification") metrics.visionAttempts.inc({ task, provider: "sol", result: "bypassed" }, 0);
}

export function render(): string {
  const out: string[] = [];
  for (const f of families) {
    out.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
    for (const [k, v] of f.values) out.push(`${f.name}${k ? `{${k}}` : ""} ${v}`);
  }
  return out.join("\n") + "\n";
}
