import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

const base = (size: number, className?: string): SVGProps<SVGSVGElement> => ({
  width: size,
  height: size,
  viewBox: "0 0 20 20",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.5,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
  className: `shrink-0 ${className ?? ""}`.trim()
});

/** Architectural layered vault / blueprint codex for Living Library */
export function IconLibrary({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M10 3.2L16.2 6.4L10 9.6L3.8 6.4L10 3.2Z" />
      <path d="M4.2 10.2L10 13.2L15.8 10.2" />
      <path d="M4.2 13.7L10 16.7L15.8 13.7" />
    </svg>
  );
}

/** Orbital pulse loop for Automations */
export function IconAutomations({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M15.4 6.6A6.5 6.5 0 1 0 16.5 10" />
      <path d="M15.6 3.5V6.8H12.3" />
      <path d="M10.4 7L8.2 10.3H10.5L9.5 13.2L12.2 9.7H9.9L10.4 7Z" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Triangular mesh constellation hub for Babel Nodes */
export function IconNodes({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <circle cx="10" cy="4.4" r="2.1" />
      <circle cx="4.8" cy="14.6" r="2.1" />
      <circle cx="15.2" cy="14.6" r="2.1" />
      <path d="M8.8 6.2L5.9 12.6" />
      <path d="M11.2 6.2L14.1 12.6" />
      <path d="M6.9 14.6H13.1" />
    </svg>
  );
}

/** Interlocking faceted module tiles with rotated keystone */
export function IconModules({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="3.2" y="3.2" width="5.3" height="5.3" rx="1.4" />
      <rect x="3.2" y="11.5" width="5.3" height="5.3" rx="1.4" />
      <rect x="11.5" y="11.5" width="5.3" height="5.3" rx="1.4" />
      <path d="M14.15 2.7L17.3 5.85L14.15 9L11 5.85L14.15 2.7Z" />
    </svg>
  );
}

/** Precision hexagonal dial for Settings */
export function IconSettings({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M10 2.6L16.2 6.2V13.8L10 17.4L3.8 13.8V6.2L10 2.6Z" />
      <circle cx="10" cy="10" r="2.5" />
    </svg>
  );
}

/** Left sidebar toggle icon */
export function IconSidebarLeft({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="2.8" y="3.4" width="14.4" height="13.2" rx="2.4" />
      <path d="M7.6 3.5V16.5" />
    </svg>
  );
}

/** Right sidebar toggle icon */
export function IconSidebarRight({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="2.8" y="3.4" width="14.4" height="13.2" rx="2.4" />
      <path d="M12.4 3.5V16.5" />
    </svg>
  );
}

/** Overview card trigger icon */
export function IconOverview({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="3.2" y="3.2" width="13.6" height="13.6" rx="2.5" />
      <path d="M6.6 7.2H13.4" />
      <path d="M6.6 10H13.4" />
      <path d="M6.6 12.8H10.6" />
    </svg>
  );
}

/** Dual-sheet code review icon */
export function IconReview({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="5.6" y="3" width="10.4" height="12" rx="2" />
      <path d="M3.6 6.2V15.2C3.6 16.3 4.5 17.2 5.6 17.2H12.8" />
      <path d="M10.8 6.8V11.2" />
      <path d="M8.6 9H13" />
    </svg>
  );
}

/** Clean folded file / diff sheet icon */
export function IconFiles({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M5.2 3H11.6L15.4 6.8V15.6C15.4 16.4 14.7 17 13.9 17H5.2C4.4 17 3.8 16.4 3.8 15.6V4.4C3.8 3.6 4.4 3 5.2 3Z" />
      <path d="M11.4 3V7H15.4" />
    </svg>
  );
}

/** Crisp terminal prompt glyph */
export function IconTerminal({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="2.8" y="3.6" width="14.4" height="12.8" rx="2.4" />
      <path d="M6.2 8L8.6 10.2L6.2 12.4" />
      <path d="M10.6 12.4H13.6" />
    </svg>
  );
}

/** Orbital browser globe glyph */
export function IconBrowser({ size = 16, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <circle cx="10" cy="10" r="6.8" />
      <ellipse cx="10" cy="10" rx="3" ry="6.8" />
      <path d="M3.5 10H16.5" />
    </svg>
  );
}

/** Minimal folder icon for sidebar conversation rows */
export function IconFolder({ size = 13, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M2.8 5.6C2.8 4.7 3.5 4 4.4 4H7.6L9.1 5.7H15.6C16.5 5.7 17.2 6.4 17.2 7.3V14.4C17.2 15.3 16.5 16 15.6 16H4.4C3.5 16 2.8 15.3 2.8 14.4V5.6Z" />
    </svg>
  );
}

/** Minimal filter sliders icon for Recent / Idle header */
export function IconFilter({ size = 14, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M3.2 6H16.8" />
      <path d="M3.2 10H16.8" />
      <path d="M3.2 14H16.8" />
      <circle cx="7" cy="6" r="1.4" fill="currentColor" />
      <circle cx="13" cy="10" r="1.4" fill="currentColor" />
      <circle cx="8.5" cy="14" r="1.4" fill="currentColor" />
    </svg>
  );
}

/** Crisp rounded archive box with downward arrow */
export function IconArchive({ size = 15, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="3.2" y="3.4" width="13.6" height="13.2" rx="2.4" />
      <path d="M3.4 7H16.6" />
      <path d="M10 9.1V13.9" />
      <path d="M7.8 11.8L10 14L12.2 11.8" />
    </svg>
  );
}

/** Crisp rounded archive box with upward restore arrow */
export function IconArchiveRestore({ size = 15, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <rect x="3.2" y="3.4" width="13.6" height="13.2" rx="2.4" />
      <path d="M3.4 7H16.6" />
      <path d="M10 13.9V9.1" />
      <path d="M7.8 11.2L10 9L12.2 11.2" />
    </svg>
  );
}

/** Subtle compose plus icon */
export function IconPlus({ size = 15, className, ...props }: IconProps) {
  return (
    <svg {...base(size, className)} {...props}>
      <path d="M10 4.2V15.8" />
      <path d="M4.2 10H15.8" />
    </svg>
  );
}

/** Live Voice waveform bars with top-right 4-point sparkle */
export function IconLiveVoice({ size = 17, className, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className ?? ""}`.trim()}
      {...props}
    >
      <rect x="3.4" y="8.4" width="2.1" height="5.2" rx="1.05" fill="currentColor" />
      <rect x="7.3" y="5.6" width="2.1" height="10.2" rx="1.05" fill="currentColor" />
      <rect x="11.2" y="9.1" width="2.1" height="5.6" rx="1.05" fill="currentColor" />
      <path
        d="M14.8 3.2L15.48 5.22L17.5 5.9L15.48 6.58L14.8 8.6L14.12 6.58L12.1 5.9L14.12 5.22L14.8 3.2Z"
        fill="currentColor"
      />
    </svg>
  );
}
