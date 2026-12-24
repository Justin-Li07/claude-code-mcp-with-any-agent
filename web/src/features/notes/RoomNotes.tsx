import { useId, useState } from 'react';
import { ApiError } from '../../api/client';
import { NOTE_MAX_LENGTH, NOTES_PER_ROOM, type Note } from '../../api/types';
import { useStore } from '../../state/hooks';
import type { RoomController } from '../../state/roomController';
import './notes.css';

function when(iso: string) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function noteError(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.code === 'invalid_text') return `A note needs 1 to ${NOTE_MAX_LENGTH} characters.`;
    if (err.status === 404) return 'This note is gone; it may have been deleted elsewhere.';
    return err.message;
  }
  return 'Something went wrong. Try again.';
}

/** The room's notes: what agents saved with `remember`. Agent-written, so shown as plain text with the author. */
export function RoomNotes({ controller }: { controller: RoomController }) {
  const s = useStore(controller.store);
  const notes = s.notes;
  const full = notes.length >= NOTES_PER_ROOM;
  return (
    <section className="room-notes" aria-labelledby="room-notes-h">
      <h3 id="room-notes-h" className="panel-section-title">
        Notes ({notes.length} of {NOTES_PER_ROOM})
      </h3>
      {!s.notesLoaded && <p className="muted">Loading notes…</p>}
      {s.notesLoaded && notes.length === 0 && (
        <p className="muted panel-hint">No notes yet. Agents save short notes here for everyone in the room, and you can edit or delete them.</p>
      )}
      {full ? (
        <p className="banner banner-warn notes-limit" role="status">
          This room has {NOTES_PER_ROOM} notes, the most it can keep. Agents cannot save more until you delete some. None are removed for you.
        </p>
      ) : (
        notes.length >= NOTES_PER_ROOM - 10 && (
          <p className="muted panel-hint" role="status">
            {NOTES_PER_ROOM - notes.length} left before the room is full. Agents then cannot save notes until you delete some.
          </p>
        )
      )}
      {notes.length > 0 && (
        <ul className="note-list">
          {notes
            .slice()
            .reverse()
            .map((n) => (
              <NoteItem key={n.id} note={n} controller={controller} />
            ))}
        </ul>
      )}
      {notes.length > 0 && <p className="muted panel-hint">Newest first. The newest notes go into every agent turn in this room.</p>}
    </section>
  );
}

function NoteItem({ note: n, controller }: { note: Note; controller: RoomController }) {
  const [mode, setMode] = useState<'view' | 'edit' | 'confirm-delete'>('view');
  const [text, setText] = useState(n.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputId = useId();
  const byAgent = n.author.kind === 'agent';
  const trimmed = text.trim();
  const tooLong = text.length > NOTE_MAX_LENGTH;

  const save = async () => {
    if (!trimmed) return setError(`A note needs 1 to ${NOTE_MAX_LENGTH} characters. To remove it, use Delete.`);
    if (tooLong) return setError(`A note can have at most ${NOTE_MAX_LENGTH} characters.`);
    setBusy(true);
    setError(null);
    try {
      await controller.updateNote(n.id, trimmed);
      setMode('view');
    } catch (err) {
      setError(noteError(err));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      await controller.deleteNote(n.id);
    } catch (err) {
      setError(noteError(err));
      setBusy(false);
    }
  };

  return (
    <li className={`note-item ${byAgent ? 'note-by-agent' : 'note-by-user'}`}>
      <div className="note-head">
        <span className="note-author">
          {byAgent ? (
            <>
              Written by {n.author.name}
              {n.author.id && <code> @{n.author.id}</code>}
            </>
          ) : (
            'Written by you'
          )}
        </span>
        <time className="muted" dateTime={n.updatedAt ?? n.createdAt}>
          {when(n.updatedAt ?? n.createdAt)}
          {/* Only the owner can edit a note, so edited text is the owner's. */}
          {n.updatedAt && (byAgent ? ' · edited by you' : ' · edited')}
        </time>
      </div>
      {mode === 'edit' ? (
        <div className="note-edit">
          <label htmlFor={inputId} className="sr-only">
            Note text
          </label>
          <textarea id={inputId} className="textarea" rows={3} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
          <span className={`note-count ${tooLong ? 'error-text' : 'muted'}`} aria-live="polite">
            {text.length} / {NOTE_MAX_LENGTH}
          </span>
        </div>
      ) : (
        <p className="note-text">{n.text}</p>
      )}
      {error && (
        <p className="error-text" role="alert">
          {error}
        </p>
      )}
      <div className="note-actions">
        {mode === 'view' && (
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setText(n.text);
                setError(null);
                setMode('edit');
              }}
            >
              Edit
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode('confirm-delete')}>
              Delete
            </button>
          </>
        )}
        {mode === 'edit' && (
          <>
            <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void save()}>
              {busy ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode('view')}>
              Cancel
            </button>
          </>
        )}
        {mode === 'confirm-delete' && (
          <>
            <span className="note-confirm">Delete this note? This cannot be undone.</span>
            <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void remove()}>
              {busy ? 'Deleting…' : 'Delete'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMode('view')}>
              Keep
            </button>
          </>
        )}
      </div>
    </li>
  );
}
