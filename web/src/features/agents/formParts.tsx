import { useEffect, useRef, type ReactNode } from 'react';
import './forms.css';

export interface FieldA11y {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

/** Label, hint and error around one control, wired up for screen readers. */
export function Field(props: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: string | null;
  required?: boolean;
  children: (a11y: FieldA11y) => ReactNode;
}) {
  const hintId = props.hint ? `${props.id}-hint` : undefined;
  const errId = props.error ? `${props.id}-error` : undefined;
  const describedBy = [hintId, errId].filter(Boolean).join(' ') || undefined;
  return (
    <div className="tf-field">
      <label className="tf-label" htmlFor={props.id}>
        {props.label}
        {props.required ? <span className="tf-required"> (required)</span> : null}
      </label>
      {props.children({
        id: props.id,
        'aria-describedby': describedBy,
        ...(props.error ? { 'aria-invalid': true as const } : {}),
      })}
      {props.hint ? (
        <p className="tf-hint" id={hintId}>
          {props.hint}
        </p>
      ) : null}
      {props.error ? (
        <p className="tf-error" id={errId}>
          {props.error}
        </p>
      ) : null}
    </div>
  );
}

/** Error about the whole form, announced when it appears. */
export function FormError({ message }: { message: string | null }) {
  return (
    <div role="alert" className={message ? 'tf-form-error' : 'tf-sr-only'}>
      {message}
    </div>
  );
}

/**
 * Inline confirmation for a destructive action. Focus moves to Cancel when it opens,
 * Escape cancels, and focus returns to whatever opened it.
 */
export function ConfirmDelete(props: {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const titleId = useRef(`tf-confirm-${Math.random().toString(36).slice(2)}`).current;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    cancelRef.current?.focus();
    return () => {
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);
  return (
    <div
      className="tf-confirm"
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={`${titleId}-body`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          props.onCancel();
        }
      }}
    >
      <h3 className="tf-confirm-title" id={titleId}>
        {props.title}
      </h3>
      <div className="tf-confirm-body" id={`${titleId}-body`}>
        {props.children}
      </div>
      <FormError message={props.error ?? null} />
      <div className="tf-actions">
        <button type="button" className="tf-btn" ref={cancelRef} onClick={props.onCancel} disabled={props.busy}>
          Cancel
        </button>
        <button type="button" className="tf-btn tf-btn-danger" onClick={props.onConfirm} disabled={props.busy}>
          {props.busy ? 'Deleting…' : props.confirmLabel}
        </button>
      </div>
    </div>
  );
}

/** Move focus back to a control once React has re-rendered it. */
export function focusSoon(id: string) {
  setTimeout(() => document.getElementById(id)?.focus(), 0);
}
