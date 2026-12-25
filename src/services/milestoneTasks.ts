import { Task } from '../models/Admin.js';

/**
 * Where each milestone went after an edit: old index → new index, or null if it was removed. Matched by title (its own place
 * first, for repeated titles); one with a new title in the same place was renamed.
 */
export function movedTo(before: string[], after: string[]): (number | null)[] {
  const taken = new Set<number>();
  const claim = (i: number) => { taken.add(i); return i; };
  const to: (number | null)[] = before.map((t, i) => (after[i] === t ? claim(i) : null));
  before.forEach((t, i) => { if (to[i] === null) { const k = after.findIndex((x, j) => x === t && !taken.has(j)); if (k >= 0) to[i] = claim(k); } });
  // Only when nothing was added or removed: otherwise a new title here is a different milestone.
  if (before.length === after.length) before.forEach((_, i) => { if (to[i] === null && !taken.has(i)) to[i] = claim(i); });
  return to;
}

/** Tasks are linked to a milestone by its position, so they move with it; a removed milestone's tasks stay on the project. */
export async function tasksFollow(projectId: string, before: string[], after: string[]) {
  const to = movedTo(before, after);
  if (to.every((n, i) => n === i)) return;
  const tasks = await Task.find({ projectId, milestoneIndex: { $gte: 0 } }).select('milestoneIndex').lean();
  const ops = tasks.flatMap((t) => {
    const n = to[t.milestoneIndex!] ?? null;
    return n === t.milestoneIndex ? [] : [{ updateOne: { filter: { _id: t._id }, update: n === null ? { $unset: { milestoneIndex: 1 as const } } : { $set: { milestoneIndex: n } } } }];
  });
  if (ops.length) await Task.bulkWrite(ops);
}
