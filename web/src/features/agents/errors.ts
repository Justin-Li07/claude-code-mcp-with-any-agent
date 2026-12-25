import { ApiError } from '../../api/client';

/** A server or client error mapped to the form field it belongs to. */
export interface FieldError {
  /** Field name, or null for an error about the whole form. */
  field: string | null;
  message: string;
}

const KNOWN: Record<string, FieldError> = {
  invalid_name: { field: 'name', message: 'Enter a name of 1 to 80 characters.' },
  invalid_provider: { field: 'provider', message: 'Choose one of the listed providers.' },
  invalid_webhook: {
    field: 'webhookUrl',
    message:
      'The webhook address was refused. It must start with https://, must not point to a private or local address, and is only for Grok Bot agents.',
  },
  credential_store_unavailable: {
    field: 'webhookKey',
    message:
      'The key could not be saved because the system credential store (Windows Credential Manager) is missing or failed. Nothing was stored.',
  },
  builtin_agent: { field: null, message: 'Built-in mock agents cannot be edited or deleted.' },
  invalid_project_path: {
    field: 'projectPath',
    message:
      'Use an existing folder, written as a full path such as C:\\Users\\you\\code\\app. A drive root or a system folder is not allowed.',
  },
  invalid_agent: { field: 'agentIds', message: 'One of the chosen agents no longer exists. Refresh the list and choose again.' },
  uncommitted_changes: {
    field: null,
    message:
      'Nothing was deleted, because a team copy of the project has changes that are not committed. Ask the team to commit them, or discard them, first.',
  },
  network: { field: null, message: 'Cannot reach the hub. Is the server running?' },
  forbidden_host: { field: null, message: 'The hub refused the request (unexpected host).' },
  forbidden_origin: { field: null, message: 'The hub refused the request (unexpected origin).' },
  forbidden_proxy: { field: null, message: 'The hub refused the request because it appears to be behind a proxy or tunnel.' },
};

/** Turn anything thrown by the API client into a plain message, placed next to the right field. */
export function toFieldError(err: unknown): FieldError {
  if (err instanceof ApiError) {
    const known = KNOWN[err.code];
    // v1.24: a refused name says which character, in the hub's own words; show them beside the field.
    if (err.code === 'invalid_name' && err.message) return { field: 'name', message: err.message };
    if (known) return known;
    return { field: null, message: err.message || 'Something went wrong. Please try again.' };
  }
  return { field: null, message: 'Something went wrong. Please try again.' };
}
