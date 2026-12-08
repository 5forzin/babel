import { defineBabelModule } from "@babel-harness/sdk";

export const frontendUiPackModule = defineBabelModule({
  manifest: {
    id: "babel.pack-frontend-ui",
    name: "Studio Frontend UI Pack",
    version: "0.1.0",
    description:
      "Curated minimalist React + Tailwind v4 UI primitives (Spotlight Card, Bento Grid, Pricing Matrix, Command Bar, Tactile Switch).",
    author: "Babel",
    capabilities: ["library-pack"]
  },
  activate(ctx) {
    ctx.registerLibraryPack({
      id: "babel.pack-frontend-ui",
      name: "Studio Frontend UI Pack",
      description: "High-craft dark-first studio UI components ready to drop into React + Tailwind apps.",
      items: [
        {
          id: "studio-spotlight-card",
          title: "Spotlight Surface Card",
          description:
            "Minimalist dark surface card with pointer-tracking radial spotlight border and specular top hairline.",
          kind: "component",
          language: "tsx",
          framework: "react",
          tags: ["react", "tailwind", "card", "spotlight", "landing", "ui"],
          usageNotes:
            "Wrap dashboard KPIs or landing feature blocks. Uses pure CSS custom properties for 60fps cursor tracking.",
          dependencies: ["react"],
          code: `import React, { useRef } from "react";

export function SpotlightCard({
  title,
  eyebrow,
  description,
  children,
  className = ""
}: {
  title: string;
  eyebrow?: string;
  description?: string;
  children?: React.ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);

  const onMove = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = ref.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    el.style.setProperty("--mx", \`\${e.clientX - rect.left}px\`);
    el.style.setProperty("--my", \`\${e.clientY - rect.top}px\`);
  };

  return (
    <div
      ref={ref}
      onMouseMove={onMove}
      className={\`group relative overflow-hidden rounded-2xl border border-white/10 bg-[#131518] p-6 transition-colors hover:border-white/20 \${className}\`}
    >
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -inset-px opacity-0 transition-opacity duration-300 group-hover:opacity-100"
        style={{
          background:
            "radial-gradient(280px circle at var(--mx, 50%) var(--my, 0%), rgba(255,255,255,0.09), transparent 70%)"
        }}
      />
      <div className="relative z-10">
        {eyebrow && <div className="text-xs font-medium tracking-wide text-zinc-400">{eyebrow}</div>}
        <h3 className="mt-1 text-base font-medium tracking-tight text-zinc-100">{title}</h3>
        {description && <p className="mt-2 text-sm leading-6 text-zinc-400">{description}</p>}
        {children && <div className="mt-4">{children}</div>}
      </div>
    </div>
  );
}`
        },
        {
          id: "studio-bento-grid",
          title: "Asymmetric Bento Feature Grid",
          description: "Responsive 12-column bento grid layout for SaaS hero features and capability showcases.",
          kind: "component",
          language: "tsx",
          framework: "react",
          tags: ["react", "tailwind", "bento", "grid", "landing", "layout"],
          usageNotes: "Assign colSpan 7/5 on alternating rows for crisp editorial asymmetry.",
          dependencies: ["react"],
          code: `import React from "react";

export interface BentoItem {
  id: string;
  title: string;
  subtitle: string;
  span?: "wide" | "narrow" | "full";
  visual?: React.ReactNode;
}

export function BentoGrid({ items }: { items: BentoItem[] }) {
  return (
    <section className="mx-auto grid max-w-6xl grid-cols-1 gap-4 px-6 md:grid-cols-12">
      {items.map((item) => {
        const spanCls =
          item.span === "full"
            ? "md:col-span-12"
            : item.span === "wide"
              ? "md:col-span-7"
              : "md:col-span-5";
        return (
          <article
            key={item.id}
            className={\`relative flex flex-col justify-between overflow-hidden rounded-2xl border border-white/10 bg-[#131518] p-6 \${spanCls}\`}
          >
            <div>
              <h3 className="text-lg font-medium tracking-tight text-zinc-100">{item.title}</h3>
              <p className="mt-2 max-w-md text-sm leading-6 text-zinc-400">{item.subtitle}</p>
            </div>
            {item.visual && <div className="mt-6">{item.visual}</div>}
          </article>
        );
      })}
    </section>
  );
}`
        },
        {
          id: "studio-pricing-tiers",
          title: "Minimalist Pricing Matrix",
          description: "Three-tier SaaS pricing section with highlighted focal plan and billing cadence switch.",
          kind: "component",
          language: "tsx",
          framework: "react",
          tags: ["react", "tailwind", "pricing", "saas", "landing"],
          usageNotes: "Supports annual discount calculation cleanly with tabular-nums.",
          dependencies: ["react", "lucide-react"],
          code: `import { Check } from "lucide-react";
import { useState } from "react";

export interface PricingTier {
  id: string;
  name: string;
  monthlyPrice: number;
  description: string;
  features: string[];
  featured?: boolean;
  ctaLabel: string;
}

export function PricingMatrix({ tiers, onSelect }: { tiers: PricingTier[]; onSelect: (id: string) => void }) {
  const [annual, setAnnual] = useState(true);

  return (
    <section className="mx-auto max-w-6xl px-6 py-16">
      <div className="flex items-center justify-center gap-3 pb-10 text-sm">
        <button
          type="button"
          onClick={() => setAnnual(false)}
          className={\`rounded-lg px-3 py-1.5 \${!annual ? "bg-white text-black font-medium" : "text-zinc-400"}\`}
        >
          Monthly
        </button>
        <button
          type="button"
          onClick={() => setAnnual(true)}
          className={\`rounded-lg px-3 py-1.5 \${annual ? "bg-white text-black font-medium" : "text-zinc-400"}\`}
        >
          Annual (-20%)
        </button>
      </div>

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        {tiers.map((tier) => {
          const price = annual ? Math.round(tier.monthlyPrice * 0.8) : tier.monthlyPrice;
          return (
            <div
              key={tier.id}
              className={\`flex flex-col justify-between rounded-2xl border p-6 \${
                tier.featured ? "border-white/25 bg-[#1B1D20]" : "border-white/10 bg-[#131518]"
              }\`}
            >
              <div>
                <h3 className="text-base font-medium text-zinc-100">{tier.name}</h3>
                <p className="mt-1 text-sm text-zinc-400">{tier.description}</p>
                <div className="mt-6 flex items-baseline gap-1 tabular-nums">
                  <span className="text-4xl font-semibold tracking-tight text-white">\${price}</span>
                  <span className="text-sm text-zinc-400">/mo</span>
                </div>
                <ul className="mt-6 space-y-2.5 text-sm text-zinc-300">
                  {tier.features.map((f) => (
                    <li key={f} className="flex items-center gap-2">
                      <Check className="h-4 w-4 text-zinc-100" />
                      <span>{f}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <button
                type="button"
                onClick={() => onSelect(tier.id)}
                className={\`mt-8 h-10 w-full rounded-xl text-sm font-medium transition-colors \${
                  tier.featured
                    ? "bg-white text-black hover:bg-zinc-200"
                    : "border border-white/15 bg-white/5 text-white hover:bg-white/10"
                }\`}
              >
                {tier.ctaLabel}
              </button>
            </div>
          );
        })}
      </div>
    </section>
  );
}`
        },
        {
          id: "studio-kpi-strip",
          title: "Precision Telemetry Metric Strip",
          description: "Compact tabular-nums metric strip with delta pills for dashboards and ops consoles.",
          kind: "component",
          language: "tsx",
          framework: "react",
          tags: ["react", "tailwind", "dashboard", "metrics", "kpi"],
          dependencies: ["react"],
          code: `export interface KpiMetric {
  label: string;
  value: string;
  delta?: string;
  positive?: boolean;
}

export function KpiMetricStrip({ metrics }: { metrics: KpiMetric[] }) {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      {metrics.map((m) => (
        <div
          key={m.label}
          className="rounded-xl border border-white/10 bg-[#131518] px-4 py-3.5"
        >
          <div className="text-xs font-medium text-zinc-400">{m.label}</div>
          <div className="mt-2 flex items-baseline justify-between gap-2 tabular-nums">
            <span className="text-2xl font-semibold tracking-tight text-zinc-100">{m.value}</span>
            {m.delta && (
              <span
                className={\`rounded-md px-1.5 py-0.5 text-xs font-medium \${
                  m.positive ? "bg-emerald-500/15 text-emerald-400" : "bg-rose-500/15 text-rose-400"
                }\`}
              >
                {m.delta}
              </span>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}`
        }
      ]
    });
  }
});

export default frontendUiPackModule;
