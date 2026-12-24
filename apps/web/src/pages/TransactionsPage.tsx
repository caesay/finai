import type {
  Category,
  Transaction,
  TransactionQuery,
  TransactionSortField,
  TransactionSubscription,
  TransferLeg,
} from '@finai/shared';
import { HOME_CURRENCY, toHome } from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { createColumnHelper, tableFeatures, useTable } from '@tanstack/react-table';
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import {
  dismissTransfer,
  listAccounts,
  listCategories,
  listTransactions,
  pairTransfer,
  updateTransaction,
} from '../api/finance.js';
import { useChatController } from '../chat/ChatContext.js';
import { HomeMoney } from '../components/HomeMoney.js';
import { ImportDialog } from '../components/ImportDialog.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';
import { SplitDialog } from '../components/SplitDialog.js';
import { TransferDialog } from '../components/TransferDialog.js';
import { CheckIcon, CloseIcon, EditIcon, SparkleIcon } from '../components/icons.js';
import { formatDate, formatMoney } from '../lib/money.js';

const features = tableFeatures({});
const helper = createColumnHelper<typeof features, Transaction>();
const EMPTY_ROWS: Transaction[] = [];

const PAGE_SIZES = [25, 50, 100];

/**
 * Rich transaction table. Paging, sorting, searching and filtering all happen
 * on the server — the client holds only the query, which lives in the URL so a
 * filtered view can be linked to (the Accounts page does exactly that).
 */
export function TransactionsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = queryFromParams(searchParams);

  const [searchDraft, setSearchDraft] = useState(query.search ?? '');
  const [isImporting, setImporting] = useState(false);
  const [dialog, setDialog] = useState<{
    kind: 'split' | 'transfer';
    transaction: Transaction;
  } | null>(null);

  // Debounce typing so each keystroke does not hit the API.
  useEffect(() => {
    const timer = setTimeout(() => {
      if ((query.search ?? '') !== searchDraft) {
        updateParams({ search: searchDraft, page: '1' });
      }
    }, 300);

    return () => clearTimeout(timer);
    // Intentionally keyed on the draft alone: re-running when the committed
    // query changes would fight the user's typing.
  }, [searchDraft]);

  function updateParams(changes: Record<string, string | null>) {
    const next = new URLSearchParams(searchParams);
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === '') next.delete(key);
      else next.set(key, value);
    }
    setSearchParams(next, { replace: true });
  }

  const accounts = useQuery({ queryKey: ['accounts'], queryFn: listAccounts });
  const categories = useQuery({ queryKey: ['categories'], queryFn: listCategories });
  const transactions = useQuery({
    queryKey: ['transactions', query],
    queryFn: () => listTransactions(query),
  });

  const possibleTransfers = useQuery({
    queryKey: ['transactions', { possibleTransfers: true, pageSize: 1 }],
    queryFn: () => listTransactions({ possibleTransfers: true, pageSize: 1 }),
  });

  const chat = useChatController();
  const queryClient = useQueryClient();
  const recategorize = useMutation({
    mutationFn: ({ id, categoryId }: { id: string; categoryId: string | null }) =>
      updateTransaction(id, { categoryId }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['transactions'] });
      await queryClient.invalidateQueries({ queryKey: ['audit'] });
      await queryClient.invalidateQueries({ queryKey: ['decisions'] });
      await queryClient.invalidateQueries({ queryKey: ['review'] });
    },
  });

  /** Answers a suggested transfer: yes pairs the two rows, no stops suggesting it. */
  const answerSuggestion = useMutation({
    mutationFn: async ({ id, otherId, accept }: SuggestionAnswer) => {
      if (accept) await pairTransfer(id, otherId);
      else await dismissTransfer(id, otherId);
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['transactions'] }),
  });

  const columns = useMemo(
    () =>
      helper.columns([
        helper.accessor('postedAt', {
          header: 'Date',
          cell: (context) => <span className="mono">{formatDate(context.getValue())}</span>,
        }),
        helper.accessor('description', {
          header: 'Description',
          cell: (context) => (
            <div className="cell-stack">
              <span>{context.getValue()}</span>
              {context.row.original.notes && (
                <span className="dim cell-note">{context.row.original.notes}</span>
              )}
              {context.row.original.subscription && (
                <SubscriptionChip subscription={context.row.original.subscription} />
              )}
            </div>
          ),
        }),
        helper.accessor('statementBalanceMinor', {
          header: 'Balance',
          cell: (context) => {
            const balance = context.getValue();
            const { currency, exchangeRate } = context.row.original;
            return (
              <span className="mono dim">
                {balance === null ? (
                  '—'
                ) : (
                  <HomeMoney
                    amountMinor={balance}
                    currency={currency}
                    homeAmountMinor={toHome(balance, exchangeRate)}
                    exchangeRate={exchangeRate}
                  />
                )}
              </span>
            );
          },
        }),
        helper.accessor('accountName', {
          header: 'Account',
          cell: (context) => (
            <span className="dim">
              {context.row.original.accountBank} · {context.getValue()}
            </span>
          ),
        }),
        helper.display({
          id: 'category',
          header: 'Category',
          cell: (context) => (
            <CategoryCell
              transaction={context.row.original}
              categories={categories.data ?? []}
              isSaving={
                recategorize.isPending && recategorize.variables.id === context.row.original.id
              }
              onChange={(categoryId) =>
                recategorize.mutate({ id: context.row.original.id, categoryId })
              }
              onAsk={() => chat.ask(categorizationPrompt(context.row.original))}
              onSplit={() => setDialog({ kind: 'split', transaction: context.row.original })}
              onTransfer={() => setDialog({ kind: 'transfer', transaction: context.row.original })}
              isAnswering={
                answerSuggestion.isPending &&
                answerSuggestion.variables.id === context.row.original.id
              }
              onAnswer={(otherId, accept) =>
                answerSuggestion.mutate({ id: context.row.original.id, otherId, accept })
              }
            />
          ),
        }),
        helper.accessor('amountMinor', {
          header: 'Amount',
          cell: (context) => (
            <span
              className={`mono amount ${context.getValue() < 0 ? 'amount--negative' : 'amount--positive'}`}
            >
              <HomeMoney
                amountMinor={context.getValue()}
                currency={context.row.original.currency}
                homeAmountMinor={context.row.original.homeAmountMinor}
                exchangeRate={context.row.original.exchangeRate}
              />
            </span>
          ),
        }),
      ]),
    [categories.data, recategorize, answerSuggestion, chat],
  );

  const table = useTable({
    features,
    columns,
    data: transactions.data?.items ?? EMPTY_ROWS,
  });

  const page = transactions.data?.page ?? 1;
  const totalPages = transactions.data?.totalPages ?? 1;
  const activeAccount = accounts.data?.find((account) => account.id === query.accountId);

  return (
    <>
      <PageHeader
        title="Transactions"
        description={
          activeAccount
            ? `Filtered to ${activeAccount.bank} — ${activeAccount.name}.`
            : 'Every transaction across all accounts.'
        }
        actions={
          <button
            type="button"
            className="button"
            disabled={(accounts.data ?? []).length === 0}
            onClick={() => setImporting(true)}
          >
            import csv
          </button>
        }
      />

      {isImporting && accounts.data && (
        <ImportDialog
          accounts={accounts.data}
          initialAccountId={query.accountId}
          onClose={() => setImporting(false)}
        />
      )}

      {dialog?.kind === 'split' && (
        <SplitDialog
          transaction={dialog.transaction}
          categories={categories.data ?? []}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'transfer' && (
        <TransferDialog transaction={dialog.transaction} onClose={() => setDialog(null)} />
      )}

      {(possibleTransfers.data?.total ?? 0) > 0 && !query.possibleTransfers && (
        <div className="notice">
          <span>
            {possibleTransfers.data?.total} transactions look like transfers between your accounts.
            Until you confirm them they count as income and spending.
          </span>
          <button
            type="button"
            className="button"
            onClick={() => {
              setSearchDraft('');
              setSearchParams({ possibleTransfers: 'true' }, { replace: true });
            }}
          >
            review
          </button>
        </div>
      )}

      <div className="filters">
        <input
          className="filters__search"
          value={searchDraft}
          placeholder="Search description, notes or account…"
          onChange={(event) => setSearchDraft(event.target.value)}
        />

        <select
          value={query.accountId ?? ''}
          onChange={(event) => updateParams({ accountId: event.target.value, page: '1' })}
        >
          <option value="">All accounts</option>
          {(accounts.data ?? []).map((account) => (
            <option key={account.id} value={account.id}>
              {account.bank} — {account.name}
            </option>
          ))}
        </select>

        <select
          value={
            query.possibleTransfers
              ? 'possible-transfers'
              : query.uncategorized
                ? 'uncategorized'
                : (query.categoryId ?? '')
          }
          onChange={(event) => {
            const value = event.target.value;
            updateParams({
              categoryId:
                value === 'uncategorized' || value === 'possible-transfers' ? null : value,
              uncategorized: value === 'uncategorized' ? 'true' : null,
              possibleTransfers: value === 'possible-transfers' ? 'true' : null,
              page: '1',
            });
          }}
        >
          <option value="">All categories</option>
          <option value="uncategorized">Uncategorized</option>
          <option value="possible-transfers">Possible transfers</option>
          {(categories.data ?? []).map((category) => (
            <option key={category.id} value={category.id}>
              {category.name}
            </option>
          ))}
        </select>

        <label className="field field--inline">
          <span className="label">from</span>
          <input
            type="date"
            value={query.from ?? ''}
            onChange={(event) => updateParams({ from: event.target.value, page: '1' })}
          />
        </label>

        <label className="field field--inline">
          <span className="label">to</span>
          <input
            type="date"
            value={query.to ?? ''}
            onChange={(event) => updateParams({ to: event.target.value, page: '1' })}
          />
        </label>

        {searchParams.toString() !== '' && (
          <button
            type="button"
            className="button button--ghost"
            onClick={() => {
              setSearchDraft('');
              setSearchParams(new URLSearchParams(), { replace: true });
            }}
          >
            clear
          </button>
        )}
      </div>

      {transactions.isError && <p className="error">{transactions.error.message}</p>}
      {recategorize.isError && <p className="error">{recategorize.error.message}</p>}
      {answerSuggestion.isError && <p className="error">{answerSuggestion.error.message}</p>}

      <div className="table-wrap">
        <table className="table">
          <thead>
            {table.getHeaderGroups().map((group) => (
              <tr key={group.id}>
                {group.headers.map((header) => {
                  const sortField = toSortField(header.column.id);
                  const isSorted = sortField && (query.sort ?? 'postedAt') === sortField;

                  return (
                    <th key={header.id} className={sortField ? 'th--sortable' : undefined}>
                      {sortField ? (
                        <button
                          type="button"
                          className="th__button"
                          onClick={() =>
                            updateParams({
                              sort: sortField,
                              direction: isSorted && query.direction === 'asc' ? 'desc' : 'asc',
                              page: '1',
                            })
                          }
                        >
                          <table.FlexRender header={header} />
                          {isSorted && (
                            <span aria-hidden>{query.direction === 'asc' ? '↑' : '↓'}</span>
                          )}
                        </button>
                      ) : (
                        <table.FlexRender header={header} />
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>

          <tbody>
            {table.getRowModel().rows.map((row) => (
              <tr
                key={row.id}
                className={row.original.kind === 'adjustment' ? 'row--adjustment' : undefined}
              >
                {row.getAllCells().map((cell) => (
                  <td key={cell.id}>
                    <table.FlexRender cell={cell} />
                  </td>
                ))}
              </tr>
            ))}

            {/* The first load has no data at all, so the message cannot hang off
                an empty items array. */}
            {transactions.isPending && (
              <tr>
                <td colSpan={6} className="table__empty">
                  <LoadingLine>Loading transactions…</LoadingLine>
                </td>
              </tr>
            )}

            {!transactions.isPending && transactions.data?.items.length === 0 && (
              <tr>
                <td colSpan={6} className="dim table__empty">
                  No transactions match this view.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="table-footer">
        <div className="table-footer__totals mono">
          <span className="amount--positive">
            in {formatMoney(transactions.data?.totals.inMinor ?? 0, HOME_CURRENCY)}
          </span>
          <span className="amount--negative">
            out {formatMoney(transactions.data?.totals.outMinor ?? 0, HOME_CURRENCY)}
          </span>
          <span>net {formatMoney(transactions.data?.totals.netMinor ?? 0, HOME_CURRENCY)}</span>
          {(transactions.data?.totals.unconvertedCount ?? 0) > 0 && (
            <span className="dim">
              {transactions.data?.totals.unconvertedCount} not counted, no rate yet
            </span>
          )}
        </div>

        <div className="pager">
          {/* Paging, sorting and searching all refetch while the current page
              stays on screen; without this the table just looks stale. */}
          {transactions.isFetching && !transactions.isPending && (
            <Spinner label="Refreshing transactions" />
          )}
          <span className="label">
            {transactions.data?.total ?? 0} rows · page {page} of {totalPages}
          </span>

          <select
            value={query.pageSize ?? 25}
            onChange={(event) => updateParams({ pageSize: event.target.value, page: '1' })}
          >
            {PAGE_SIZES.map((size) => (
              <option key={size} value={size}>
                {size} / page
              </option>
            ))}
          </select>

          <button
            type="button"
            className="button button--ghost"
            disabled={page <= 1}
            onClick={() => updateParams({ page: String(page - 1) })}
          >
            prev
          </button>
          <button
            type="button"
            className="button button--ghost"
            disabled={page >= totalPages}
            onClick={() => updateParams({ page: String(page + 1) })}
          >
            next
          </button>
        </div>
      </div>
    </>
  );
}

/** The other half's own amount, when the money changed currency on the way. */
function exchanged(transaction: Transaction, leg: TransferLeg): string {
  return leg.currency === transaction.currency
    ? ''
    : ` as ${formatMoney(Math.abs(leg.amountMinor), leg.currency)}`;
}

function SubscriptionChip({ subscription }: { subscription: TransactionSubscription }) {
  const { id, name, status } = subscription;
  return (
    <Link
      className={`chip subscription-chip${status === 'suggested' ? ' chip--off' : ''}`}
      to={`/subscriptions/${id}`}
      title={status === 'suggested' ? 'Possibly a payment for this subscription' : undefined}
    >
      {name}
    </Link>
  );
}

/** Picker entries that open a dialog instead of choosing a category. */
const SPLIT = '__split';
const TRANSFER = '__transfer';

interface SuggestionAnswer {
  id: string;
  otherId: string;
  accept: boolean;
}

/**
 * Category shows as plain text until you act on it: the pen swaps in a picker
 * with confirm and cancel, the sparkle hands the transaction to the assistant
 * to categorize it and everything like it. The picker also leads to splitting the
 * transaction or pairing it as a transfer, since both replace its category.
 */
function CategoryCell({
  transaction,
  categories,
  isSaving,
  onChange,
  onAsk,
  onSplit,
  onTransfer,
  isAnswering,
  onAnswer,
}: {
  transaction: Transaction;
  categories: Category[];
  isSaving: boolean;
  onChange: (categoryId: string | null) => void;
  onAsk: () => void;
  onSplit: () => void;
  onTransfer: () => void;
  isAnswering: boolean;
  onAnswer: (otherId: string, accept: boolean) => void;
}) {
  const [isEditing, setEditing] = useState(false);
  const [draft, setDraft] = useState(transaction.categoryId ?? '');

  const { transfer, splits, suggestedTransfer } = transaction;

  if (transfer) {
    return (
      <div className="category-cell">
        <span className="category-chip dim">
          {transaction.amountMinor < 0 ? 'to' : 'from'} {transfer.accountBank} ·{' '}
          {transfer.accountName}
          {exchanged(transaction, transfer)}
        </span>
        <button
          type="button"
          className="icon-button"
          aria-label="Change transfer"
          onClick={onTransfer}
        >
          <EditIcon size={14} />
        </button>
      </div>
    );
  }

  if (splits.length > 1) {
    return (
      <div className="category-cell">
        <div className="cell-stack">
          {splits.map((split, index) => (
            <span key={index} style={{ color: split.categoryColor ?? undefined }}>
              {split.categoryName ?? 'uncategorized'}{' '}
              <span className="mono dim cell-note">
                {formatMoney(split.amountMinor, transaction.currency)}
              </span>
            </span>
          ))}
        </div>
        <button type="button" className="icon-button" aria-label="Change split" onClick={onSplit}>
          <EditIcon size={14} />
        </button>
      </div>
    );
  }

  if (isEditing) {
    return (
      <div className="category-cell">
        <select
          className="cell-select"
          value={draft}
          autoFocus
          onChange={(event) => {
            const { value } = event.target;
            if (value !== SPLIT && value !== TRANSFER) {
              setDraft(value);
              return;
            }
            setEditing(false);
            if (value === SPLIT) onSplit();
            else onTransfer();
          }}
        >
          <option value={SPLIT}>split between categories…</option>
          <option value={TRANSFER}>transfer between accounts…</option>
          <option value="">uncategorized</option>
          {categories.map((category) => (
            <option key={category.id} value={category.id}>
              {category.name}
            </option>
          ))}
        </select>

        <button
          type="button"
          className="icon-button icon-button--confirm"
          aria-label="Save category"
          onClick={() => {
            if (draft !== (transaction.categoryId ?? '')) onChange(draft === '' ? null : draft);
            setEditing(false);
          }}
        >
          <CheckIcon size={14} />
        </button>

        <button
          type="button"
          className="icon-button"
          aria-label="Cancel"
          onClick={() => {
            setDraft(transaction.categoryId ?? '');
            setEditing(false);
          }}
        >
          <CloseIcon size={14} />
        </button>
      </div>
    );
  }

  const category = (
    <div className="category-cell">
      <span
        className={transaction.categoryName ? 'category-chip' : 'dim'}
        style={
          transaction.categoryColor
            ? { borderColor: transaction.categoryColor, color: transaction.categoryColor }
            : undefined
        }
        title={transaction.rule ? `Chosen by the rule "${transaction.rule.name}"` : undefined}
      >
        {transaction.categoryName ?? 'uncategorized'}
      </span>

      {/* The row keeps showing the old category until the server confirms the
          new one, so the wait belongs on the row itself. */}
      {isSaving ? (
        <Spinner label="Saving the category" />
      ) : (
        <button
          type="button"
          className="icon-button"
          aria-label="Change category"
          onClick={() => setEditing(true)}
        >
          <EditIcon size={14} />
        </button>
      )}

      <button
        type="button"
        className="icon-button icon-button--accent"
        aria-label="Ask the assistant for a category"
        title="Ask the assistant to categorize transactions like this"
        onClick={onAsk}
      >
        <SparkleIcon size={14} />
      </button>
    </div>
  );

  if (!suggestedTransfer) return category;

  return (
    <div className="cell-stack">
      {category}
      <div className="category-cell suggestion">
        <span className="cell-note">
          transfer {transaction.amountMinor < 0 ? 'to' : 'from'} {suggestedTransfer.accountBank} ·{' '}
          {suggestedTransfer.accountName}
          {exchanged(transaction, suggestedTransfer)}, {formatDate(suggestedTransfer.postedAt)}?
        </span>
        {isAnswering ? (
          <Spinner label="Saving your answer" />
        ) : (
          <>
            <button
              type="button"
              className="icon-button icon-button--confirm icon-button--shown"
              aria-label="Yes, this is a transfer"
              title="Yes, this is a transfer"
              onClick={() => onAnswer(suggestedTransfer.id, true)}
            >
              <CheckIcon size={14} />
            </button>
            <button
              type="button"
              className="icon-button icon-button--shown"
              aria-label="No, these are separate"
              title="No, these are separate"
              onClick={() => onAnswer(suggestedTransfer.id, false)}
            >
              <CloseIcon size={14} />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * The message the sparkle drops into the chat box. It is written, not sent —
 * the assistant acts on it as soon as it is, so you get to say more first, and
 * whether it goes to the conversation already open or a fresh one.
 */
function categorizationPrompt(transaction: Transaction): string {
  return [
    `Look at the transaction "${transaction.description}" on ${transaction.postedAt}`,
    `(${formatMoney(transaction.amountMinor, transaction.currency)}, ${transaction.accountBank} — ${transaction.accountName})`,
    'and work out which category fits it and others like it.',
  ].join('\n');
}

function queryFromParams(params: URLSearchParams): TransactionQuery {
  const query: TransactionQuery = {
    page: Number(params.get('page') ?? '1'),
    pageSize: Number(params.get('pageSize') ?? '25'),
  };

  const search = params.get('search');
  if (search) query.search = search;

  const accountId = params.get('accountId');
  if (accountId) query.accountId = accountId;

  const categoryId = params.get('categoryId');
  if (categoryId) query.categoryId = categoryId;

  if (params.get('uncategorized') === 'true') query.uncategorized = true;
  if (params.get('possibleTransfers') === 'true') query.possibleTransfers = true;

  const from = params.get('from');
  if (from) query.from = from;

  const to = params.get('to');
  if (to) query.to = to;

  const sort = toSortField(params.get('sort') ?? '');
  if (sort) query.sort = sort;

  const direction = params.get('direction');
  if (direction === 'asc' || direction === 'desc') query.direction = direction;

  return query;
}

function toSortField(value: string): TransactionSortField | null {
  return value === 'postedAt' || value === 'amountMinor' || value === 'description' ? value : null;
}
