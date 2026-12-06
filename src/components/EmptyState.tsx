/**
 * 通用空狀態元件。
 */

import type { ReactNode } from "react";

interface EmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  icon?: ReactNode;
  /** 清單刪到空、換成這個空狀態時，焦點落在標題（標題可由程式聚焦，並標成所在區塊的落點） */
  focusLanding?: boolean;
}

export function EmptyState({
  title,
  description,
  actionLabel,
  onAction,
  icon,
  focusLanding = false,
}: EmptyStateProps) {
  return (
    <div className="empty-state-container">
      <div className="empty-state-icon" aria-hidden="true">
        {icon || (
          <svg
            width="120"
            height="120"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <circle cx="12" cy="12" r="10" />
            <path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" />
            <path d="M2 12h20" />
            <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
          </svg>
        )}
      </div>
      <h3
        className="empty-state-title"
        {...(focusLanding ? { tabIndex: -1, "data-focus-landing": true } : {})}
      >
        {title}
      </h3>
      <p className="empty-state-description">{description}</p>
      {actionLabel && onAction && (
        <button className="btn btn-primary" onClick={onAction}>
          {actionLabel}
        </button>
      )}
    </div>
  );
}
