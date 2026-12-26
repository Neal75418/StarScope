/**
 * 骨架元件：載入中的佔位顯示。
 */

import type { CSSProperties } from "react";
import "./Skeleton.css";

interface SkeletonProps {
  variant?: "text" | "circular" | "rounded";
  width?: string | number;
  height?: string | number;
  style?: CSSProperties;
}

export function Skeleton({ variant = "text", width, height, style }: SkeletonProps) {
  const styles: CSSProperties = {
    width,
    height,
    ...style,
  };

  return <span aria-hidden="true" className={`skeleton skeleton-${variant}`} style={styles} />;
}
