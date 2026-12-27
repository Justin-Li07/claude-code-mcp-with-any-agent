import type { Steps } from './activityStore';

/** The hub keeps this many steps for a message; one more entry after them says that the rest were not kept. */
export const STEP_LIMIT = 300;

export function isEndNote(index: number): boolean {
  return index >= STEP_LIMIT;
}

/** Different files the agent says it changed, leaving out changes that failed or were refused. */
export function fileCount(steps: Steps): number {
  const paths = new Set<string>();
  for (const a of steps) if (a.status === 'done' || a.status === 'running') for (const f of a.files) paths.add(f.path);
  return paths.size;
}

/** "7 steps, 2 files changed, 1 failed": numbers and the app's own words only. */
export function summary(steps: Steps): string {
  const kept = steps.slice(0, STEP_LIMIT);
  const count = (st: string) => kept.filter((a) => a.status === st).length;
  const files = fileCount(kept);
  const out = [steps.length > STEP_LIMIT ? `More than ${STEP_LIMIT} steps` : kept.length === 1 ? '1 step' : `${kept.length} steps`];
  if (files > 0) out.push(files === 1 ? '1 file changed' : `${files} files changed`);
  if (count('failed') > 0) out.push(`${count('failed')} failed`);
  if (count('refused') > 0) out.push(`${count('refused')} refused`);
  return out.join(', ');
}
