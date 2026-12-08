import { useId } from "react";

export function ThinkingOrbit({ size = 16, className = "" }: { size?: number; className?: string }) {
  const gradId = useId();
  const tailId = useId();

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={`shrink-0 ${className}`.trim()}>
      <defs>
        <linearGradient id={gradId} x1="4" y1="3" x2="20" y2="21" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--text-ink-primary)" stopOpacity="0.95" />
          <stop offset="55%" stopColor="var(--accent-primary)" stopOpacity="0.85" />
          <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity="0" />
        </linearGradient>
        <linearGradient id={tailId} x1="20" y1="20" x2="4" y2="4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="var(--text-ink-secondary)" stopOpacity="0.55" />
          <stop offset="100%" stopColor="var(--text-ink-secondary)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.14" strokeWidth="1.75" />
      <g className="orbit-spin">
        <path d="M 12 3 A 9 9 0 0 1 20.8 13.8" stroke={`url(#${gradId})`} strokeWidth="2.1" strokeLinecap="round" />
      </g>
      <g className="orbit-spin-reverse">
        <path d="M 12 18.2 A 6.2 6.2 0 0 1 6.2 14.1" stroke={`url(#${tailId})`} strokeWidth="1.5" strokeLinecap="round" />
      </g>
      <circle cx="12" cy="12" r="2.4" fill="var(--text-ink-primary)" className="orbit-core" />
    </svg>
  );
}
