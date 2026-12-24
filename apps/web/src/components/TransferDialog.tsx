import type { Transaction } from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { listTransferCandidates, pairTransfer, unpairTransfer } from '../api/finance.js';
import { formatDate, formatMoney } from '../lib/money.js';
import { Modal } from './Modal.js';
import { LoadingLine, Spinner } from './Spinner.js';

/** Pairs a transaction with its other half, or takes an existing pair apart. */
export function TransferDialog({
  transaction,
  onClose,
}: {
  transaction: Transaction;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const { transfer } = transaction;

  const candidates = useQuery({
    queryKey: ['transactions', 'transfer-candidates', transaction.id],
    queryFn: () => listTransferCandidates(transaction.id),
    enabled: transfer === null,
  });

  const onSuccess = async () => {
    onClose();
    await queryClient.invalidateQueries({ queryKey: ['transactions'] });
  };
  const pair = useMutation({
    mutationFn: (otherId: string) => pairTransfer(transaction.id, otherId),
    onSuccess,
  });
  const unpair = useMutation({ mutationFn: () => unpairTransfer(transaction.id), onSuccess });

  return (
    <Modal narrow title="Transfer between accounts" onClose={onClose}>
      <p className="dialog-subject">
        {transaction.description}{' '}
        <span className="mono dim">
          {formatMoney(transaction.amountMinor, transaction.currency)} ·{' '}
          {formatDate(transaction.postedAt)} · {transaction.accountBank} — {transaction.accountName}
        </span>
      </p>

      {transfer ? (
        <>
          <p>
            Paired with “{transfer.description}” on {formatDate(transfer.postedAt)} in{' '}
            {transfer.accountBank} — {transfer.accountName}
            {transfer.currency !== transaction.currency &&
              `, as ${formatMoney(transfer.amountMinor, transfer.currency)}`}
            .
          </p>
          <p className="dim">
            Unpairing turns these back into two separate transactions, both uncategorized.
          </p>
          <div>
            <button
              type="button"
              className="button"
              disabled={unpair.isPending}
              onClick={() => unpair.mutate()}
            >
              {unpair.isPending && <Spinner label="Unpairing the transfer" />}
              unpair
            </button>
          </div>
        </>
      ) : (
        <>
          <p className="dim">
            Choose the other half. The two become one transfer, which counts as neither income nor
            spending, and any category they had is removed.
          </p>

          {candidates.isPending && <LoadingLine>Looking for the other half…</LoadingLine>}
          {candidates.isError && <p className="error">{candidates.error.message}</p>}
          {candidates.data?.length === 0 && (
            <p>
              No other account has {formatMoney(0 - transaction.amountMinor, transaction.currency)},
              or about as much in another currency, within 30 days of this.
            </p>
          )}

          <ul className="card-list">
            {candidates.data?.map((leg) => (
              <li key={leg.id} className="card">
                <div className="card__main">
                  <span>{leg.description}</span>
                  <span className="label">
                    {formatDate(leg.postedAt)} · {leg.accountBank} — {leg.accountName}
                    {leg.currency !== transaction.currency &&
                      ` · ${formatMoney(leg.amountMinor, leg.currency)}`}
                  </span>
                </div>
                <button
                  type="button"
                  className="button"
                  disabled={pair.isPending}
                  onClick={() => pair.mutate(leg.id)}
                >
                  {pair.isPending && pair.variables === leg.id && (
                    <Spinner label="Pairing the transfer" />
                  )}
                  pair
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {pair.isError && <p className="error">{pair.error.message}</p>}
      {unpair.isError && <p className="error">{unpair.error.message}</p>}
    </Modal>
  );
}
