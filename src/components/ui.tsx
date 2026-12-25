import type { ReactNode } from "react";

export function PageHeading({ eyebrow, title, description }: { eyebrow: string; title: string; description: string }) {
  return <div className="page-heading"><p className="eyebrow">{eyebrow}</p><h1>{title}</h1><p>{description}</p></div>;
}

export function Panel({ title, subtitle, action, children, className = "" }: {
  title: string; subtitle?: string; action?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={`panel ${className}`}><div className="panel-heading"><div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>{action}</div>{children}</section>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function Feedback({ error }: { error?: string }) {
  return error ? <div className="notice error" role="alert">{error}</div> : null;
}

export function Loading() {
  return <div className="loading" role="status"><span />Loading financial data…</div>;
}

export function CategoryDot({ color }: { color: string }) {
  return <span aria-hidden="true" className="category-dot" style={{ background: color }} />;
}

export function Stat({ label, value, detail, color = "" }: { label: string; value: string; detail: ReactNode; color?: string }) {
  return <div className="stat panel"><p>{label}</p><strong className={color}>{value}</strong><div>{detail}</div></div>;
}

export const chartTooltip = { backgroundColor: "#18181d", border: "1px solid #303039", borderRadius: 9, color: "#f4f4f5", fontSize: 13 };
export const axisColor = "#a1a1aa";
