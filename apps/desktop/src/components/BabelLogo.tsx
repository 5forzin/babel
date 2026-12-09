/**
 * Faceted Spire — Babel's modular chevron obelisk brand mark.
 * Rendered in theme-aware monochrome `var(--logo-fg)` for crisp optical legibility from 16px to 256px.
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
      <path d="M12 2.2L17.4 6.6L12 9.8L6.6 6.6L12 2.2Z" fill="var(--logo-fg)" />
      <path d="M5.2 9.1L12 13.1L18.8 9.1L20.4 12.4L12 17.3L3.6 12.4L5.2 9.1Z" fill="var(--logo-fg)" />
      <path d="M3.1 15.1L12 20.2L20.9 15.1L21.7 17.4L12 22.4L2.3 17.4L3.1 15.1Z" fill="var(--logo-fg)" />
    </svg>
  );
}
