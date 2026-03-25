import type { PropsWithChildren } from "react";

export function Panel(props: PropsWithChildren<{ title: string; tone?: "neutral" | "accent" }>) {
  return (
    <section className={`panel ${props.tone === "accent" ? "panel-accent" : ""}`}>
      <div className="panel-header">
        <h2>{props.title}</h2>
      </div>
      <div className="panel-body">{props.children}</div>
    </section>
  );
}

export function Metric(props: { label: string; value: string | number }) {
  return (
    <div className="metric">
      <span className="metric-label">{props.label}</span>
      <strong className="metric-value">{props.value}</strong>
    </div>
  );
}
