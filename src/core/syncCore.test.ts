import { describe, expect, it } from "vitest";
import { isBlockedSensitivePath, scanTextForSecrets } from "./secretScanner";
import { makeConflictCopyPath, threeWayMerge } from "./threeWayMerge";

describe("secretScanner", () => {
  it("blocks sensitive credential file patterns", () => {
    expect(isBlockedSensitivePath(".env")).toBe(true);
    expect(isBlockedSensitivePath("config/.env.production")).toBe(true);
    expect(isBlockedSensitivePath("certs/private.pem")).toBe(true);
    expect(isBlockedSensitivePath("ssh/id_rsa")).toBe(true);
    expect(isBlockedSensitivePath("notes/architecture.md")).toBe(false);
    expect(isBlockedSensitivePath("scripts/query.sql")).toBe(false);
  });

  it("detects leaked tokens, AWS keys, private keys, and DB connection passwords", () => {
    const leaky = [
      "const gh = 'ghp_1234567890abcdefghij1234567890';",
      "const aws = 'AKIAIOSFODNN7EXAMPLE';",
      "const db = 'postgres://admin:supersecret@db.internal:5432/prod';",
      "-----BEGIN PRIVATE KEY-----",
    ].join("\n");

    const findings = scanTextForSecrets("scripts/config.py", leaky);
    expect(findings.length).toBe(4);
    expect(findings.map((f) => f.line)).toEqual([1, 2, 3, 4]);

    const clean = "SELECT user_id, SUM(amount) FROM orders GROUP BY 1;\n";
    expect(scanTextForSecrets("scripts/query.sql", clean)).toEqual([]);
  });
});

describe("threeWayMerge", () => {
  it("auto-merges strictly disjoint local and remote edits cleanly", () => {
    const base = "line 1\nline 2\nline 3\nline 4\nline 5";
    const local = "line 1 edited locally\nline 2\nline 3\nline 4\nline 5";
    const remote = "line 1\nline 2\nline 3\nline 4\nline 5 edited remotely";

    const result = threeWayMerge(base, local, remote);
    expect(result).toEqual({
      status: "merged",
      content: "line 1 edited locally\nline 2\nline 3\nline 4\nline 5 edited remotely",
    });
  });

  it("reports conflict on overlapping edits without injecting git markers", () => {
    const base = "# Title\n\nOriginal paragraph.\n";
    const local = "# Title\n\nLocal rewrite.\n";
    const remote = "# Title\n\nRemote rewrite.\n";

    const result = threeWayMerge(base, local, remote);
    expect(result).toEqual({ status: "conflict" });
  });

  it("formats conflict copy filenames preserving directory and extension", () => {
    const fixedDate = new Date(2026, 11, 8, 10, 30);
    expect(makeConflictCopyPath("docs/spec.md", fixedDate)).toBe(
      "docs/spec.conflict-20261208-1030.md",
    );
    expect(makeConflictCopyPath("README", fixedDate)).toBe(
      "README.conflict-20261208-1030",
    );
  });
});
