import type { ReactNode } from 'react';
import { NavLink } from 'react-router-dom';

import { useReviewRefresh, useReviewStatus } from '../lib/review.js';
import {
  AccountsIcon,
  AuditIcon,
  BudgetsIcon,
  CategoriesIcon,
  ConnectionsIcon,
  DecisionsIcon,
  OverviewIcon,
  RulesIcon,
  SubscriptionsIcon,
  TransactionsIcon,
} from './icons.js';

const NAV_ITEMS = [
  { to: '/', label: 'Overview', Icon: OverviewIcon, end: true },
  { to: '/accounts', label: 'Accounts', Icon: AccountsIcon, end: false },
  { to: '/transactions', label: 'Transactions', Icon: TransactionsIcon, end: false },
  { to: '/decisions', label: 'Decisions', Icon: DecisionsIcon, end: false },
  { to: '/rules', label: 'Rules', Icon: RulesIcon, end: false },
  { to: '/budgets', label: 'Budgets', Icon: BudgetsIcon, end: false },
  { to: '/subscriptions', label: 'Subscriptions', Icon: SubscriptionsIcon, end: false },
  { to: '/connections', label: 'Connections', Icon: ConnectionsIcon, end: false },
  { to: '/categories', label: 'Categories', Icon: CategoriesIcon, end: false },
  { to: '/audit', label: 'Audit', Icon: AuditIcon, end: false },
];

/** App chrome: permanent left sidebar plus the routed content column. */
export function Shell({ children }: { children: ReactNode }) {
  useReviewRefresh();
  const review = useReviewStatus().data;
  /** What is waiting for an answer, by the page it is on. */
  const waiting: Record<string, number> = {
    '/decisions': review?.openDecisions ?? 0,
    '/subscriptions': review?.suggestedSubscriptions ?? 0,
  };

  return (
    <div className="shell">
      <nav className="sidebar">
        <div className="sidebar__brand">
          <span className="wordmark">finai</span>
        </div>

        <ul className="sidebar__nav">
          {NAV_ITEMS.map(({ to, label, Icon, end }) => (
            <li key={to}>
              <NavLink
                to={to}
                end={end}
                className={({ isActive }) => `nav-item${isActive ? ' nav-item--active' : ''}`}
              >
                <Icon />
                <span>{label}</span>
                {(waiting[to] ?? 0) > 0 && (
                  <span
                    className="label nav-item__count"
                    aria-label={`${String(waiting[to])} waiting for you`}
                  >
                    {waiting[to]}
                  </span>
                )}
              </NavLink>
            </li>
          ))}
        </ul>

        <div className="sidebar__footer">
          <span className="label">local deployment</span>
        </div>
      </nav>

      <main className="content">{children}</main>
    </div>
  );
}

/** Standard page header: title on the left, actions on the right. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <header className="page-header">
      <div>
        <h1 className="title">{title}</h1>
        {description && <p className="dim page-header__description">{description}</p>}
      </div>
      {actions && <div className="page-header__actions">{actions}</div>}
    </header>
  );
}
