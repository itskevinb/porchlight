import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { backInView, loadMe, useAuth } from "./auth";
import { SignInPage } from "./pages/SignIn";
import { Nav } from "./components/Nav";
import { Link, parse, usePath } from "./router";
import { NowPage } from "./pages/Now";
import { CameraPage } from "./pages/Camera";
import { MomentsPage } from "./pages/Moments";
import { MomentPage } from "./pages/Moment";
import { AskPage } from "./pages/Ask";
import { PlaybackPage } from "./pages/Playback";

// The tabs, a camera and a moment (where a push lands) are in the main bundle; settings, zones and invite pages load
// when opened (with qrcode), so the first load on cellular is smaller. A deploy replaces the chunk files, so an app
// left open across one gets a failed import: it reloads once to pick up the new build instead of showing an error.
const RELOADED = "porchlight-chunk-reload";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function page<M extends Record<K, ComponentType<any>>, K extends keyof M>(load: () => Promise<M>, name: K) {
  return lazy(() =>
    load().then(
      (m) => {
        try {
          sessionStorage.removeItem(RELOADED); // a page loaded: the next failed one may reload again
        } catch {
          // no storage
        }
        return { default: m[name] };
      },
      (e) => {
        try {
          if (!sessionStorage.getItem(RELOADED)) { // once: offline, it would reload forever
            sessionStorage.setItem(RELOADED, "1");
            location.reload();
          }
        } catch {
          // no storage (private window): the error boundary offers the reload
        }
        throw e;
      },
    ),
  );
}

const SetupPage = page(() => import("./pages/Setup"), "SetupPage");
const SettingsPage = page(() => import("./pages/Settings"), "SettingsPage");
const PersonPage = page(() => import("./pages/Person"), "PersonPage");
const LocationPage = page(() => import("./pages/Location"), "LocationPage");
const CameraSetupPage = page(() => import("./pages/CameraSetup"), "CameraSetupPage");
const InstallPage = page(() => import("./pages/Install"), "InstallPage");
const FacesPage = page(() => import("./pages/Faces"), "FacesPage");
const FacePersonPage = page(() => import("./pages/Faces"), "FacePersonPage");
const WatchPage = page(() => import("./pages/Watch"), "WatchPage");
const AimPage = page(() => import("./pages/Aim"), "AimPage");
const CameraHealthPage = page(() => import("./pages/CameraHealth"), "CameraHealthPage");
const IgnoreSuggestionPage = page(() => import("./pages/IgnoreSuggestion"), "IgnoreSuggestionPage");
const HomeKitPage = page(() => import("./pages/HomeKit"), "HomeKitPage");
const ZonesPage = page(() => import("./pages/Zones"), "ZonesPage");
const SharesPage = page(() => import("./pages/Shares"), "SharesPage");
const RecapPage = page(() => import("./pages/Recap"), "RecapPage");
const loading = <p className="hint settings-loading">Loading…</p>;
// Pages only admins can use (their links are hidden from everyone else). Opened by URL they made admin calls and
// showed a 403 or a blank screen with no way back (WEB-18). The server checks every one of these calls anyway.
const ADMIN_ONLY: string[] = ["zones", "aim", "homekit", "ignoreSuggestion", "facePerson", "person", "install", "cameraSetup", "shares", "audit", "offsite", "api"];
const AuditPage = page(() => import("./pages/Audit"), "AuditPage");
const OffsitePage = page(() => import("./pages/Offsite"), "OffsitePage");
const ApiAccessPage = page(() => import("./pages/ApiAccess"), "ApiAccessPage");

export function App() {
  const route = parse(usePath());
  const auth = useAuth();
  useEffect(() => {
    loadMe();
    const shown = () => document.visibilityState === "visible" && backInView();
    document.addEventListener("visibilitychange", shown);
    return () => document.removeEventListener("visibilitychange", shown);
  }, []);

  useEffect(() => {
    if (route.page === "now" || route.page === "camera" || route.page === "moment" || route.page === "zones" || route.page === "playback" || route.page === "recap" || route.page === "settings" || route.page === "person" || route.page === "location" || route.page === "cameraSetup" || route.page === "install" || route.page === "faces" || route.page === "facePerson" || route.page === "setup" || route.page === "shares" || route.page === "audit" || route.page === "api") return; // they set their own
    document.title = route.page === "moments" ? "Moments · Porchlight" : route.page === "ask" ? "Ask · Porchlight" : "Porchlight";
  }, [route.page]);

  // Invite links work signed in or not; everything else waits for a session.
  if (route.page === "setup") return <main><Suspense fallback={loading}><SetupPage key={route.token} token={route.token} /></Suspense></main>;
  if (auth.kind === "loading")
    return (
      <main>
        {auth.failed && (
          <div className="page empty">
            <p>Can't reach Porchlight. Trying again…</p>
            <button type="button" className="primary-button" onClick={() => loadMe()}>
              Try again
            </button>
          </div>
        )}
      </main>
    );
  if (auth.kind === "out") return <main><SignInPage /></main>;

  if (ADMIN_ONLY.includes(route.page) && !auth.me.admin)
    return (
      <main>
        <div className="page empty">
          <p>Only an admin can open this.</p>
          <Link href="/settings">Back to Settings</Link>
        </div>
      </main>
    );

  const withNav = route.page === "now" || route.page === "playback" || route.page === "moments" || route.page === "ask";
  return (
    <>
      <main className={withNav ? "with-tabbar" : undefined}>
        <Suspense fallback={loading}>
        {route.page === "now" && <NowPage />}
        {route.page === "camera" && <CameraPage key={route.id} id={route.id} />}
        {route.page === "zones" && <ZonesPage key={route.id} id={route.id} />}
        {route.page === "moments" && <MomentsPage />}
        {route.page === "moment" && <MomentPage key={route.id} id={route.id} />}
        {route.page === "ask" && <AskPage />}
        {route.page === "playback" && <PlaybackPage />}
        {route.page === "recap" && <RecapPage />}
        {route.page === "settings" && <SettingsPage />}
        {route.page === "person" && <PersonPage key={route.id} id={route.id} />}
        {route.page === "location" && <LocationPage />}
        {route.page === "cameraSetup" && <CameraSetupPage key={route.id} id={route.id} />}
        {route.page === "install" && <InstallPage />}
        {route.page === "faces" && <FacesPage />}
        {route.page === "audit" && <AuditPage />}
        {route.page === "facePerson" && <FacePersonPage key={route.id} id={route.id} />}
        {route.page === "watch" && <WatchPage key={route.id} id={route.id} />}
        {route.page === "aim" && <AimPage key={route.id} id={route.id} />}
        {route.page === "health" && <CameraHealthPage />}
        {route.page === "ignoreSuggestion" && <IgnoreSuggestionPage key={route.id} id={route.id} />}
        {route.page === "homekit" && <HomeKitPage key={route.id} id={route.id} />}
        {route.page === "shares" && <SharesPage />}
        {route.page === "offsite" && <OffsitePage />}
        {route.page === "api" && <ApiAccessPage />}
        {route.page === "missing" && (
          <div className="page empty">
            <p>There's nothing here.</p>
            <Link href="/">Back to Now</Link>
          </div>
        )}
        </Suspense>
      </main>
      {withNav && <Nav current={route.page} />}
    </>
  );
}
