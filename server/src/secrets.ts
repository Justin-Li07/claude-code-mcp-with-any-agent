/**
 * Webhook keys live in the operating system credential store (Windows Credential Manager,
 * macOS Keychain, or the Secret Service on Linux), under service `agent-hub` with the agent id
 * as the account. Never in SQLite or a file.
 */
export interface SecretStore {
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  delete(account: string): Promise<void>;
}

export class SecretStoreError extends Error {}

export const SECRET_SERVICE = 'agent-hub';

export class KeyringStore implements SecretStore {
  /** HUB_KEYRING_SERVICE is for upgrade tests only, so they never touch the owner's entries. */
  constructor(private readonly service = process.env.HUB_KEYRING_SERVICE || SECRET_SERVICE) {}

  private async entry(account: string) {
    try {
      const { AsyncEntry } = await import('@napi-rs/keyring');
      return new AsyncEntry(this.service, account);
    } catch (err) {
      throw new SecretStoreError(`The credential store is not available: ${(err as Error).message}`);
    }
  }

  async get(account: string): Promise<string | null> {
    const e = await this.entry(account);
    try {
      return (await e.getPassword()) ?? null;
    } catch (err) {
      throw new SecretStoreError(`Could not read from the credential store: ${(err as Error).message}`);
    }
  }

  async set(account: string, value: string): Promise<void> {
    const e = await this.entry(account);
    try {
      await e.setPassword(value);
    } catch (err) {
      throw new SecretStoreError(`Could not save to the credential store: ${(err as Error).message}`);
    }
  }

  async delete(account: string): Promise<void> {
    const e = await this.entry(account);
    try {
      await e.deleteCredential();
    } catch {
      // Missing entries are fine.
    }
  }
}

/** In-memory store for tests. `failing` simulates a broken credential store. */
export class MemorySecretStore implements SecretStore {
  readonly values = new Map<string, string>();
  failing = false;

  private check(): void {
    if (this.failing) throw new SecretStoreError('The credential store is not available');
  }

  async get(account: string): Promise<string | null> {
    this.check();
    return this.values.get(account) ?? null;
  }

  async set(account: string, value: string): Promise<void> {
    this.check();
    this.values.set(account, value);
  }

  async delete(account: string): Promise<void> {
    this.check();
    this.values.delete(account);
  }
}
