import type { SecretFinding } from "../types/sync";

const SENSITIVE_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".jks"];

export function isBlockedSensitivePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const fileName = lower.split("/").pop() ?? lower;
  if (
    fileName === ".env" ||
    fileName.startsWith(".env.") ||
    fileName.includes("id_rsa")
  ) {
    return true;
  }
  return SENSITIVE_SUFFIXES.some((s) => fileName.endsWith(s));
}

export function scanTextForSecrets(
  relPath: string,
  content: string,
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = content.split("\n");
  lines.forEach((line, idx) => {
    const lineNo = idx + 1;
    if (
      line.includes("BEGIN PRIVATE KEY") ||
      line.includes("BEGIN RSA PRIVATE KEY") ||
      line.includes("BEGIN OPENSSH PRIVATE KEY")
    ) {
      findings.push({ relPath, rule: "Private Key Block", line: lineNo });
    } else if (/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/.test(line)) {
      findings.push({
        relPath,
        rule: "GitHub Personal Access Token",
        line: lineNo,
      });
    } else if (/\bAKIA[0-9A-Z]{16}\b/.test(line)) {
      findings.push({ relPath, rule: "AWS Access Key ID", line: lineNo });
    } else if (/(?:postgres|mysql|mongodb):\/\/[^/\s:@]+:[^/\s@]+@/i.test(line)) {
      findings.push({
        relPath,
        rule: "Database Connection String with Credentials",
        line: lineNo,
      });
    }
  });
  return findings;
}
