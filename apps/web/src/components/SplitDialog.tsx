import type { Category, Transaction, TransactionSplitInput } from '@finai/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { updateTransaction } from '../api/finance.js';
import { formatMoney, parseMoney, toAmountInput } from '../lib/money.js';
import { CloseIcon } from './icons.js';
import { Modal } from './Modal.js';
import { Spinner } from './Spinner.js';

interface Line {
  key: number;
  categoryId: string;
  amount: string;
}

/**
 * Divides one transaction between categories. Amounts are typed without a sign;
 * they take the transaction's, so a part of a purchase cannot become income by
 * accident. A part that goes the other way is typed with a minus.
 */
export function SplitDialog({
  transaction,
  categories,
  onClose,
}: {
  transaction: Transaction;
  categories: Category[];
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const sign = transaction.amountMinor < 0 ? -1 : 1;
  const totalMinor = Math.abs(transaction.amountMinor);

  const [lines, setLines] = useState<Line[]>(() => {
    const existing = transaction.splits.map((split, index) => ({
      key: index,
      categoryId: split.categoryId ?? '',
      amount: toAmountInput(split.amountMinor * sign),
    }));
    // Opening this on an unsplit transaction is asking for a second line.
    return existing.length > 1
      ? existing
      : [...existing, { key: existing.length, categoryId: '', amount: '' }];
  });

  const parsed = lines.map((line) => parseMoney(line.amount));
  const enteredMinor = parsed.reduce<number>((total, value) => total + (value ?? 0), 0);
  const remainingMinor = totalMinor - enteredMinor;
  const isValid = remainingMinor === 0 && parsed.every((value) => value !== null && value !== 0);

  const save = useMutation({
    mutationFn: (splits: TransactionSplitInput[]) => updateTransaction(transaction.id, { splits }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['transactions'] });
      onClose();
    },
  });

  const change = (key: number, changes: Partial<Line>) =>
    setLines((current) =>
      current.map((line) => (line.key === key ? { ...line, ...changes } : line)),
    );

  return (
    <Modal
      narrow
      title="Split between categories"
      onClose={onClose}
      footer={
        <>
          <span className={remainingMinor === 0 ? 'dim' : 'error'}>
            {remainingMinor === 0
              ? 'Adds up'
              : remainingMinor > 0
                ? `${formatMoney(remainingMinor, transaction.currency)} left to assign`
                : `${formatMoney(-remainingMinor, transaction.currency)} too much`}
          </span>
          <button
            type="button"
            className="button"
            disabled={!isValid || save.isPending}
            onClick={() =>
              save.mutate(
                lines.map((line, index) => ({
                  categoryId: line.categoryId || null,
                  amountMinor: (parsed[index] ?? 0) * sign,
                })),
              )
            }
          >
            {save.isPending && <Spinner label="Saving the split" />}
            save
          </button>
        </>
      }
    >
      <p className="dialog-subject">
        {transaction.description}{' '}
        <span className="mono dim">
          {formatMoney(transaction.amountMinor, transaction.currency)}
        </span>
      </p>

      {lines.map((line, index) => (
        <div key={line.key} className="split-line">
          <select
            aria-label={`Category ${String(index + 1)}`}
            value={line.categoryId}
            onChange={(event) => change(line.key, { categoryId: event.target.value })}
          >
            <option value="">uncategorized</option>
            {categories.map((category) => (
              <option key={category.id} value={category.id}>
                {category.name}
              </option>
            ))}
          </select>
          <input
            aria-label={`Amount ${String(index + 1)}`}
            className="split-line__amount mono"
            inputMode="decimal"
            value={line.amount}
            onChange={(event) => change(line.key, { amount: event.target.value })}
          />
          <button
            type="button"
            className="icon-button icon-button--shown"
            aria-label={`Remove line ${String(index + 1)}`}
            disabled={lines.length === 1}
            onClick={() => setLines((current) => current.filter((item) => item.key !== line.key))}
          >
            <CloseIcon size={14} />
          </button>
        </div>
      ))}

      <div>
        <button
          type="button"
          className="button button--ghost"
          onClick={() =>
            setLines((current) => [
              ...current,
              {
                key: Math.max(...current.map((line) => line.key)) + 1,
                categoryId: '',
                amount: remainingMinor > 0 ? toAmountInput(remainingMinor) : '',
              },
            ])
          }
        >
          add line
        </button>
      </div>

      {save.isError && <p className="error">{save.error.message}</p>}
    </Modal>
  );
}
