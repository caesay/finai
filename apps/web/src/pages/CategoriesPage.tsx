import type { Category, CategoryKind } from '@finai/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { createCategory, deleteCategory, listCategories, updateCategory } from '../api/finance.js';
import { PageHeader } from '../components/Shell.js';
import { LoadingLine, Spinner } from '../components/Spinner.js';

/** Categories are entirely manual: add, rename, recolour, delete. The kind
 * decides whether a category can be budgeted or counts as income. */
export function CategoriesPage() {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [color, setColor] = useState('#22d3ee');
  const [kind, setKind] = useState<CategoryKind>('expense');

  const categories = useQuery({ queryKey: ['categories'], queryFn: listCategories });

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ['categories'] });
    await queryClient.invalidateQueries({ queryKey: ['transactions'] });
  };

  const create = useMutation({
    mutationFn: createCategory,
    onSuccess: async () => {
      setName('');
      await invalidate();
    },
  });

  const remove = useMutation({ mutationFn: deleteCategory, onSuccess: invalidate });

  return (
    <>
      <PageHeader
        title="Categories"
        description="Deleting a category removes its budget and leaves its transactions uncategorized."
      />

      <form
        className="panel section form"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) create.mutate({ name, color, kind });
        }}
      >
        <div className="form__row">
          <label className="field">
            <span className="label">new category</span>
            <input value={name} onChange={(event) => setName(event.target.value)} required />
          </label>

          <label className="field field--narrow">
            <span className="label">kind</span>
            <KindSelect label="Kind" value={kind} onChange={setKind} />
          </label>

          <label className="field field--narrow">
            <span className="label">colour</span>
            <input
              type="color"
              value={color}
              onChange={(event) => setColor(event.target.value)}
              className="color-input"
            />
          </label>

          <button type="submit" className="button" disabled={create.isPending}>
            {create.isPending && <Spinner label="Adding the category" />}
            add
          </button>
        </div>

        {create.isError && <span className="error">{create.error.message}</span>}
      </form>

      {categories.isError && <p className="error">{categories.error.message}</p>}
      {categories.isPending && <LoadingLine>Loading categories…</LoadingLine>}

      <ul className="card-list">
        {categories.data?.map((category) => (
          <CategoryRow
            key={category.id}
            category={category}
            isDeleting={remove.isPending && remove.variables === category.id}
            onDelete={() => remove.mutate(category.id)}
            onSaved={invalidate}
          />
        ))}
      </ul>

      {remove.isError && <p className="error">{remove.error.message}</p>}
    </>
  );
}

function CategoryRow({
  category,
  isDeleting,
  onDelete,
  onSaved,
}: {
  category: Category;
  isDeleting: boolean;
  onDelete: () => void;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(category.name);
  const [color, setColor] = useState(category.color);
  const [kind, setKind] = useState(category.kind);

  const save = useMutation({
    mutationFn: () => updateCategory(category.id, { name, color, kind }),
    onSuccess: onSaved,
  });

  const dirty = name !== category.name || color !== category.color || kind !== category.kind;

  return (
    <li className="card card--row card--wrap">
      <span className="swatch" style={{ background: color }} aria-hidden />

      <input
        className="card__input"
        value={name}
        onChange={(event) => setName(event.target.value)}
        aria-label={`Name for ${category.name}`}
      />

      <KindSelect label={`Kind for ${category.name}`} value={kind} onChange={setKind} />

      <input
        type="color"
        className="color-input"
        value={color}
        onChange={(event) => setColor(event.target.value)}
        aria-label={`Colour for ${category.name}`}
      />

      <div className="card__actions">
        <button
          type="button"
          className="button"
          disabled={!dirty || save.isPending}
          onClick={() => save.mutate()}
        >
          {save.isPending && <Spinner label="Saving the category" />}
          save
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={isDeleting}
          onClick={() => {
            if (confirm(`Delete category "${category.name}"? Rules that use it go with it.`))
              onDelete();
          }}
        >
          {isDeleting && <Spinner label="Deleting the category" />}
          delete
        </button>
      </div>

      {save.isError && <span className="error card__error">{save.error.message}</span>}
    </li>
  );
}

function KindSelect({
  label,
  value,
  onChange,
}: {
  label: string;
  value: CategoryKind;
  onChange: (kind: CategoryKind) => void;
}) {
  return (
    <select
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value as CategoryKind)}
    >
      <option value="expense">spending</option>
      <option value="income">income</option>
    </select>
  );
}
