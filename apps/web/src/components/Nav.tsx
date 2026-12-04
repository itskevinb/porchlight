import { Icon, type IconName } from "./Icon";
import { Link, type Route } from "../router";

const TABS: { page: Route["page"]; href: string; label: string; icon: IconName }[] = [
  { page: "now", href: "/", label: "Now", icon: "grid" },
  { page: "playback", href: "/playback", label: "Playback", icon: "history" },
  { page: "moments", href: "/moments", label: "Moments", icon: "list" },
  { page: "ask", href: "/ask", label: "Ask", icon: "search" },
];

export function Nav({ current }: { current: Route["page"] }) {
  return (
    <nav className="tabbar" aria-label="Main">
      {TABS.map((t) => (
        <Link key={t.page} href={t.href} className="tab" aria-current={t.page === current ? "page" : undefined}>
          <Icon name={t.icon} />
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

export function BackButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button type="button" className="icon-button" aria-label={label} onClick={onClick}>
      <Icon name="back" />
    </button>
  );
}
