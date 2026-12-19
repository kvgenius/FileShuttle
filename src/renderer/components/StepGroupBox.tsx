import { ReactNode } from 'react';

/**
 * A step group drawn as a card holding its steps (see ../../shared/stepLayout for where it sits among the steps).
 * Used by the job editor and the job cards. When the group is off, the card and its steps are dimmed.
 *
 * The header has three places: `lead` (before the name, e.g. move buttons), `title` (the name, plain or editable)
 * and `actions` (after it, at the right). `actions` is where per-group commands go, such as its switch, its menu
 * and a future "Run this group" button.
 */
export default function StepGroupBox({
  as: Tag = 'li',
  title,
  enabled,
  count,
  lead,
  actions,
  children,
  footer,
  className,
  label,
  offBadge = true,
}: {
  as?: 'li' | 'div';
  title: ReactNode;
  enabled: boolean;
  /** How many steps are in it, shown beside the name. */
  count?: number;
  lead?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** The card's accessible name, e.g. "Group Nightly". */
  label: string;
  /** Show an "Off" badge when the group is off (leave it out where a switch beside it already says so). */
  offBadge?: boolean;
}) {
  return (
    <Tag
      className={`step-group-card${enabled ? '' : ' is-off'}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={label}
    >
      <div className="step-group-head">
        {lead}
        <div className="step-group-title">{title}</div>
        {count !== undefined && (
          <span className="muted step-group-count">
            {count} step{count === 1 ? '' : 's'}
          </span>
        )}
        {!enabled && offBadge && <span className="badge subtle">Off</span>}
        <div className="step-group-actions">{actions}</div>
      </div>
      <div className="step-group-body">{children}</div>
      {footer}
    </Tag>
  );
}
