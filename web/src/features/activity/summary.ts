import type { Steps } from './activityStore';
import type { Activity } from './types';

/** Different files the agent says it changed, leaving out changes that failed, were refused or were cut short. */
function fileCount(steps: Steps): number {
  const paths = new Set<string>();
  for (const a of steps) if (a.status === 'done' || a.status === 'running') for (const f of a.files) paths.add(f.path);
  return paths.size;
}

/** "7 steps, 2 files changed, 1 failed": numbers and the app's own words only. */
export function summary(steps: Steps): string {
  const kept = steps.filter((a) => a.kind !== 'more');
  const count = (st: Activity['status']) => kept.filter((a) => a.status === st).length;
  const files = fileCount(kept);
  const out = [kept.length < steps.length ? `More than ${kept.length} steps` : kept.length === 1 ? '1 step' : `${kept.length} steps`];
  if (files > 0) out.push(files === 1 ? '1 file changed' : `${files} files changed`);
  if (count('failed') > 0) out.push(`${count('failed')} failed`);
  if (count('refused') > 0) out.push(`${count('refused')} refused`);
  return out.join(', ');
}

/** While it runs, once done, and after "Tried to": words that read on into the file, command or search. */
const VERBS: Partial<Record<Activity['kind'], [string, string, string]>> = {
  read: ['Reading', 'Read', 'read'],
  change: ['Changing', 'Changed', 'change'],
  command: ['Running', 'Ran', 'run'],
  search: ['Searching for', 'Searched for', 'search for'],
};

/**
 * The words before what a step was about. With nothing to name, the hub's label says it all
 * ("Reading a file"); otherwise ours read on: "Reading" index.html.
 */
export function stepWords(a: Activity, status: Activity['status'] = a.status): string {
  if (a.detail === null && a.files.length === 0) return a.label;
  const v = VERBS[a.kind];
  if (!v) return `${a.label}:`;
  return status === 'running' ? v[0] : status === 'done' ? v[1] : `Tried to ${v[2]}`;
}
