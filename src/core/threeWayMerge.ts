export type ThreeWayMergeResult =
  | { status: "merged"; content: string }
  | { status: "conflict" };

function changedSpan(
  base: string[],
  other: string[],
): [number, number, number] | null {
  let prefix = 0;
  while (
    prefix < base.length &&
    prefix < other.length &&
    base[prefix] === other[prefix]
  ) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < base.length - prefix &&
    suffix < other.length - prefix &&
    base[base.length - 1 - suffix] === other[other.length - 1 - suffix]
  ) {
    suffix++;
  }
  const endBase = base.length - suffix;
  const endOther = other.length - suffix;
  if (prefix === endBase && prefix === endOther) return null;
  return [prefix, endBase, endOther];
}

/**
 * Conservative 3-way line merge: merges cleanly when edits touch strictly disjoint line spans;
 * signals Conflict for overlapping edits so raw `<<<<<<<` conflict markers never corrupt Markdown.
 */
export function threeWayMerge(
  base: string,
  local: string,
  remote: string,
): ThreeWayMergeResult {
  if (local === remote) return { status: "merged", content: local };
  if (local === base) return { status: "merged", content: remote };
  if (remote === base) return { status: "merged", content: local };

  const baseLines = base.replace(/\r\n/g, "\n").split("\n");
  const localLines = local.replace(/\r\n/g, "\n").split("\n");
  const remoteLines = remote.replace(/\r\n/g, "\n").split("\n");

  const localSpan = changedSpan(baseLines, localLines);
  const remoteSpan = changedSpan(baseLines, remoteLines);

  if (!localSpan || !remoteSpan) {
    return { status: "conflict" };
  }

  const [lStart, lEndBase, lEndNew] = localSpan;
  const [rStart, rEndBase, rEndNew] = remoteSpan;

  if (lEndBase <= rStart) {
    const merged = [
      ...baseLines.slice(0, lStart),
      ...localLines.slice(lStart, lEndNew),
      ...baseLines.slice(lEndBase, rStart),
      ...remoteLines.slice(rStart, rEndNew),
      ...baseLines.slice(rEndBase),
    ].join("\n");
    return { status: "merged", content: merged };
  }

  if (rEndBase <= lStart) {
    const merged = [
      ...baseLines.slice(0, rStart),
      ...remoteLines.slice(rStart, rEndNew),
      ...baseLines.slice(rEndBase, lStart),
      ...localLines.slice(lStart, lEndNew),
      ...baseLines.slice(lEndBase),
    ].join("\n");
    return { status: "merged", content: merged };
  }

  return { status: "conflict" };
}

export function makeConflictCopyPath(relPath: string, date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
  const dot = relPath.lastIndexOf(".");
  if (dot <= relPath.lastIndexOf("/")) {
    return `${relPath}.conflict-${stamp}`;
  }
  return `${relPath.slice(0, dot)}.conflict-${stamp}${relPath.slice(dot)}`;
}
