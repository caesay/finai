import type { ReactNode } from 'react';

/** Dialog frame: a titled panel over a dimmed page. */
export function Modal({
  title,
  narrow = false,
  footer,
  onClose,
  children,
}: {
  title: string;
  narrow?: boolean;
  footer?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <div className="modal" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`modal__panel${narrow ? ' modal__panel--narrow' : ''}`}>
        <header className="modal__head">
          <span className="label">{title}</span>
          <button type="button" className="button button--ghost" onClick={onClose}>
            close
          </button>
        </header>
        <div className="modal__body">{children}</div>
        {footer && <footer className="modal__foot">{footer}</footer>}
      </div>
    </div>
  );
}
