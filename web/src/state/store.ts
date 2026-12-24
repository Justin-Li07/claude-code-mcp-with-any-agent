/** Tiny observable value for useSyncExternalStore. */
export class Store<T> {
  private listeners = new Set<() => void>();
  constructor(private state: T) {}
  get = (): T => this.state;
  set(next: T) {
    if (next === this.state) return;
    this.state = next;
    for (const l of this.listeners) l();
  }
  update(fn: (s: T) => T) {
    this.set(fn(this.state));
  }
  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };
}
