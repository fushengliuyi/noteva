import { afterEach, describe, expect, it } from "vitest";
import {
  beginKeyRecording,
  endKeyRecording,
  isKeyRecording,
  resetKeyRecordingForTests,
} from "./keyRecording";

describe("keyRecording", () => {
  afterEach(() => resetKeyRecordingForTests());

  it("starts unlocked", () => {
    expect(isKeyRecording()).toBe(false);
  });

  it("counts nested sessions and never goes below zero", () => {
    beginKeyRecording();
    expect(isKeyRecording()).toBe(true);
    beginKeyRecording();
    endKeyRecording();
    expect(isKeyRecording()).toBe(true);
    endKeyRecording();
    expect(isKeyRecording()).toBe(false);
    endKeyRecording();
    expect(isKeyRecording()).toBe(false);
  });

  it("resetKeyRecordingForTests clears any depth", () => {
    beginKeyRecording();
    beginKeyRecording();
    resetKeyRecordingForTests();
    expect(isKeyRecording()).toBe(false);
  });
});
