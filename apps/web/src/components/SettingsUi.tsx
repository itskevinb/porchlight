import type { ReactNode } from "react";
import { Icon } from "./Icon";
import { Link } from "../router";

// iOS-Settings-style building blocks: grouped cards of rows, switches and check rows.

export function Group({ title, footer, children }: { title?: string; footer?: ReactNode; children: ReactNode }) {
  return (
    <section className="group">
      {title && <h2 className="group-title">{title}</h2>}
      <div className="group-card">{children}</div>
      {footer && <p className="group-footer">{footer}</p>}
    </section>
  );
}

/** One row: label (+ optional detail line), a value or control on the right; a link or a button when tappable. */
export function Row({
  label,
  detail,
  value,
  href,
  onClick,
  control,
  tone,
  disabled,
  leading,
}: {
  label: ReactNode;
  detail?: ReactNode;
  value?: ReactNode;
  href?: string;
  onClick?: () => void;
  control?: ReactNode;
  tone?: "danger" | "accent";
  disabled?: boolean;
  leading?: ReactNode;
}) {
  const body = (
    <>
      {leading}
      <span className="row-text">
        <span className={`row-label${tone ? ` ${tone}` : ""}`}>{label}</span>
        {detail && <span className="row-detail">{detail}</span>}
      </span>
      {value !== undefined && <span className="row-value">{value}</span>}
      {control}
      {href && !control && <Icon name="chevron" size={18} color="var(--faint)" />}
    </>
  );
  if (href) return <Link href={href} className="row row-tap">{body}</Link>;
  if (onClick)
    return (
      <button type="button" className="row row-tap" onClick={onClick} disabled={disabled}>
        {body}
      </button>
    );
  return <div className="row">{body}</div>;
}

export function Switch({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} className="switch" onClick={() => onChange(!checked)} disabled={disabled}>
      <span className="switch-knob" />
    </button>
  );
}

/** A choice row with a check mark on the right when selected. */
export function CheckRow({ label, detail, checked, onChange, disabled, sub }: { label: ReactNode; detail?: ReactNode; checked: boolean; onChange: () => void; disabled?: boolean; sub?: boolean }) {
  return (
    <button type="button" className={`row row-tap${sub ? " row-sub" : ""}`} role="menuitemcheckbox" aria-checked={checked} onClick={onChange} disabled={disabled}>
      <span className="row-text">
        <span className="row-label">{label}</span>
        {detail && <span className="row-detail">{detail}</span>}
      </span>
      <span className="row-check">{checked && <Icon name="check" size={20} color="var(--accent)" />}</span>
    </button>
  );
}

export const initial = (name: string) => <span className="avatar">{(name.trim()[0] ?? "?").toUpperCase()}</span>;

/** "All cameras" or "Selected cameras" with the camera list under it (only when choosing). */
export function CameraChoice({
  value,
  onChange,
  cameras,
  allLabel = "All cameras",
  allDetail = "Including cameras added later",
}: {
  value: string[] | null;
  onChange: (v: string[] | null) => void;
  cameras: { id: string; name: string; indoor: boolean }[];
  allLabel?: string;
  allDetail?: string;
}) {
  const all = value === null;
  const toggle = (id: string) => {
    const cur = value ?? [];
    onChange(cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
  };
  return (
    <>
      <CheckRow label={allLabel} detail={allDetail} checked={all} onChange={() => onChange(null)} />
      <CheckRow label="Selected cameras" checked={!all} onChange={() => !all || onChange(cameras.map((c) => c.id))} />
      {!all &&
        cameras.map((c) => (
          <CheckRow key={c.id} sub label={c.name} detail={c.indoor ? "Indoor" : undefined} checked={value.includes(c.id)} onChange={() => toggle(c.id)} />
        ))}
    </>
  );
}
