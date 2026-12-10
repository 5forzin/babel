import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface AnchoredPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  width: number;
  align?: "left" | "right";
  matchTriggerWidth?: boolean;
  preferDownward?: boolean;
  maxHeight?: number;
  minSpaceAbove?: number;
  ariaLabel: string;
  children: React.ReactNode;
}

interface PopoverCoords {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  actualWidth: number;
}

export function AnchoredPopover({
  open,
  anchorRef,
  onClose,
  width,
  align = "left",
  matchTriggerWidth = false,
  preferDownward = false,
  maxHeight = 440,
  minSpaceAbove = 240,
  ariaLabel,
  children
}: AnchoredPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }

    const updatePosition = () => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const margin = 12;
      const gap = 8;

      const desiredWidth = matchTriggerWidth ? Math.max(width, rect.width) : width;
      const actualWidth = Math.min(desiredWidth, vw - margin * 2);
      const preferredLeft = align === "right" ? rect.right - actualWidth : rect.left;
      const left = Math.max(margin, Math.min(preferredLeft, vw - actualWidth - margin));

      const spaceAbove = rect.top - margin - gap;
      const spaceBelow = vh - rect.bottom - margin - gap;
      const openUpward = preferDownward
        ? spaceBelow < minSpaceAbove && spaceAbove > spaceBelow
        : spaceAbove >= minSpaceAbove || spaceAbove >= spaceBelow;

      if (openUpward) {
        setCoords({
          left,
          bottom: vh - rect.top + gap,
          maxHeight: Math.max(180, Math.min(maxHeight, spaceAbove)),
          actualWidth
        });
      } else {
        setCoords({
          left,
          top: rect.bottom + gap,
          maxHeight: Math.max(180, Math.min(maxHeight, spaceBelow)),
          actualWidth
        });
      }
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
    };
  }, [open, anchorRef, width, align, matchTriggerWidth, preferDownward, maxHeight, minSpaceAbove]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    return () => document.removeEventListener("mousedown", onPointerDown);
  }, [open, anchorRef, onClose]);

  if (!open || !coords) return null;

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={ariaLabel}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: "fixed",
        left: `${coords.left}px`,
        top: coords.top !== undefined ? `${coords.top}px` : undefined,
        bottom: coords.bottom !== undefined ? `${coords.bottom}px` : undefined,
        width: `${coords.actualWidth}px`,
        maxHeight: `${coords.maxHeight}px`
      }}
      className="anim-modal-in z-[60] flex flex-col overflow-hidden rounded-card bg-surface-3 shadow-overlay"
    >
      {children}
    </div>,
    document.body
  );
}
