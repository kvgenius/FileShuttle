import { ReactNode, useState } from 'react';
import Icon from './Icon';

/**
 * A step group drawn as a card holding its steps (see ../../shared/stepLayout for where it sits among the steps).
 * Used by the job editor and the job cards. When the section is off, the card and its steps are dimmed.
 *
 * The header has three places: `lead` (before the name, e.g. move buttons), `title` (the name, plain or editable)
 * and `actions` (after it, at the right). `actions` is where per-group commands go, such as its switch, its menu
 * and a future "Run this group" button.
 *
 * The card can be folded to just its header (a chevron button at the left). While folded the steps and the footer
 * are not drawn; the step count beside the name stays. `defaultCollapsed` is only the starting state.
 */
export default function StepGroupBox({
  as: Tag = 'li',
  title,
  enabled,
  count,
  lead,
  badge,
  actions,
  children,
  footer,
  className,
  label,
  offBadge = true,
  collapsible = true,
  defaultCollapsed = false,
}: {
  as?: 'li' | 'div';
  title: ReactNode;
  enabled: boolean;
  /** How many steps are in it, shown beside the name. */
  count?: number;
  lead?: ReactNode;
  /** Shown after the step count, e.g. the machine the section runs on. */
  badge?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  /** The card's accessible name, e.g. "Section Nightly". */
  label: string;
  /** Show an "Off" badge when the group is off (leave it out where a switch beside it already says so). */
  offBadge?: boolean;
  /** Show the fold/unfold button (default true). */
  collapsible?: boolean;
  defaultCollapsed?: boolean;
}) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed);
  const folded = collapsible && collapsed;
  return (
    <Tag
      className={`step-group-card${enabled ? '' : ' is-off'}${folded ? ' is-collapsed' : ''}${className ? ` ${className}` : ''}`}
      role="group"
      aria-label={label}
    >
      <div className="step-group-head">
        {collapsible && (
          <button
            type="button"
            className="icon-button step-group-fold"
            aria-expanded={!folded}
            aria-label={`${folded ? 'Show' : 'Hide'} the steps of ${label}`}
            title={folded ? 'Show steps' : 'Hide steps'}
            onClick={() => setCollapsed((value) => !value)}
          >
            <Icon name={folded ? 'right' : 'down'} size={16} />
          </button>
        )}
        {lead}
        <div className="step-group-title">{title}</div>
        {count !== undefined && (
          <span className="muted step-group-count">
            {count} step{count === 1 ? '' : 's'}
          </span>
        )}
        {badge}
        {!enabled && offBadge && <span className="badge subtle">Off</span>}
        <div className="step-group-actions">{actions}</div>
      </div>
      {!folded && <div className="step-group-body">{children}</div>}
      {!folded && footer}
    </Tag>
  );
}
