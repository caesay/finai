import type { Rule } from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { deleteRule, listRules } from '../api/review.js';
import { useChatController } from '../chat/ChatContext.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';
import { refreshAll } from '../lib/refresh.js';

/**
 * What the assistant has learned. Rules with a pattern categorize imports by
 * themselves; the rest is guidance it reads on every review. It writes them, so
 * changing one means asking it to.
 */
export function RulesPage() {
  const queryClient = useQueryClient();
  const chat = useChatController();
  const rules = useQuery({ queryKey: ['rules'], queryFn: listRules });
  const remove = useMutation({
    mutationFn: deleteRule,
    onSuccess: () => refreshAll(queryClient),
  });

  const list = (items: Rule[]) => (
    <ul className="card-list section">
      {items.map((rule) => (
        <RuleCard
          key={rule.id}
          rule={rule}
          isDeleting={remove.isPending && remove.variables === rule.id}
          onDelete={() => remove.mutate(rule.id)}
          onChange={() => chat.ask(`About the rule "${rule.name}" (${rule.id}):\n\n`)}
        />
      ))}
    </ul>
  );

  const guidance = rules.data?.filter((rule) => rule.pattern === null) ?? [];
  const automatic = rules.data?.filter((rule) => rule.pattern !== null) ?? [];

  return (
    <>
      <PageHeader
        title="Rules"
        description="What the assistant goes by when transactions are imported. Tell it in the chat to add or change one."
        actions={
          <button type="button" className="button" onClick={chat.open}>
            open chat
          </button>
        }
      />

      {rules.isError && <p className="error">{rules.error.message}</p>}
      {remove.isError && <p className="error">{remove.error.message}</p>}
      {rules.isPending && <LoadingLine>Loading rules…</LoadingLine>}

      {rules.data?.length === 0 && (
        <p className="dim">
          No rules yet. The assistant adds them when it reviews an import, or when you ask it to.
        </p>
      )}

      {guidance.length > 0 && (
        <>
          <h2 className="label">Guidance · read on every review</h2>
          {list(guidance)}
        </>
      )}

      {automatic.length > 0 && (
        <>
          <h2 className="label">Automatic · the first match wins</h2>
          {list(automatic)}
        </>
      )}
    </>
  );
}

function RuleCard({
  rule,
  isDeleting,
  onDelete,
  onChange,
}: {
  rule: Rule;
  isDeleting: boolean;
  onDelete: () => void;
  onChange: () => void;
}) {
  const limits = [
    rule.direction === 'in' && 'money in only',
    rule.direction === 'out' && 'money out only',
    rule.accountName !== null && `${rule.accountName} only`,
  ].filter(Boolean);

  return (
    <li className="card">
      <div className="card__main">
        <span className="card__title">
          {rule.name}
          {rule.categoryName !== null && (
            <span
              className="category-chip"
              style={{
                borderColor: rule.categoryColor ?? undefined,
                color: rule.categoryColor ?? undefined,
              }}
            >
              {rule.categoryName}
            </span>
          )}
        </span>
        {rule.pattern !== null && <code className="mono dim cell-note">/{rule.pattern}/i</code>}
        {rule.note !== null && <span className="rule__note">{rule.note}</span>}
        <span className="dim cell-note">
          {[
            ...limits,
            rule.pattern !== null &&
              `${String(rule.transactionCount)} ${rule.transactionCount === 1 ? 'transaction' : 'transactions'} categorized`,
          ]
            .filter(Boolean)
            .join(' · ')}
        </span>
      </div>

      <div className="card__actions">
        <button type="button" className="button button--ghost" onClick={onChange}>
          discuss
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={isDeleting}
          onClick={() => {
            const kept =
              rule.pattern === null ? '' : ' Transactions keep the category it gave them.';
            if (confirm(`Delete the rule "${rule.name}"?${kept}`)) onDelete();
          }}
        >
          {isDeleting && <Spinner label="Deleting the rule" />}
          delete
        </button>
      </div>
    </li>
  );
}
