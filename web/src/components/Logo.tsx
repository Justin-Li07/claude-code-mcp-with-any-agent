/** Tessera mark: four mosaic tiles, one set slightly apart, as many voices forming one picture. */
export function LogoMark({ size = 28, title }: { size?: number; title?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      className="logo-mark"
    >
      <rect x="3" y="3" width="12" height="12" rx="3" fill="var(--t-clay)" />
      <rect x="17" y="3" width="12" height="12" rx="3" fill="var(--t-ochre)" />
      <rect x="3" y="17" width="12" height="12" rx="3" fill="var(--t-sea)" />
      <rect x="18.5" y="18.5" width="11" height="11" rx="3" fill="var(--t-iris)" transform="rotate(12 24 24)" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <LogoMark size={26} />
      <span className="wordmark-text">Tessera</span>
    </span>
  );
}
