/**
 * Global recording lock for the shortcuts panel (#61).
 *
 * While the panel is capturing a new chord it calls `beginKeyRecording()`.
 * Every window-level shortcut listener checks `isKeyRecording()` first and
 * bails out so pressing e.g. Ctrl+S while recording cannot also save the file.
 */

let recordingDepth = 0;

export function beginKeyRecording(): void {
  recordingDepth += 1;
}

export function endKeyRecording(): void {
  recordingDepth = Math.max(0, recordingDepth - 1);
}

export function isKeyRecording(): boolean {
  return recordingDepth > 0;
}

export function resetKeyRecordingForTests(): void {
  recordingDepth = 0;
}
