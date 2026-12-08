/**
 * Minimalist geometric Tower of Babel mark — three ascending stepped architectural tiers
 * with a clean central conduit, rendered in monochrome theme-aware `var(--logo-fg)`.
 */
export function BabelLogo({ size = 20, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`.trim()}
    >
      <rect x="8.5" y="3.5" width="7" height="3.2" rx="1.2" fill="var(--logo-fg)" />
      <rect x="5.5" y="9.4" width="13" height="3.6" rx="1.4" fill="var(--logo-fg)" />
      <rect x="3" y="15.8" width="18" height="4.2" rx="1.6" fill="var(--logo-fg)" />
    </svg>
  );
}
