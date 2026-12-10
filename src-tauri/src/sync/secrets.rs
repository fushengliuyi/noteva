use serde::Serialize;

const SENSITIVE_FILE_SUFFIXES: &[&str] = &[".pem", ".key", ".p12", ".pfx", ".jks"];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretFinding {
    pub rel_path: String,
    pub rule: String,
    pub line: usize,
}

pub fn is_blocked_sensitive_path(rel_path: &str) -> bool {
    let lower = rel_path.to_ascii_lowercase();
    let file_name = lower.rsplit('/').next().unwrap_or(&lower);
    if file_name == ".env" || file_name.starts_with(".env.") || file_name.contains("id_rsa") {
        return true;
    }
    SENSITIVE_FILE_SUFFIXES.iter().any(|suf| file_name.ends_with(suf))
}

pub fn scan_text_for_secrets(rel_path: &str, content: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    for (idx, line) in content.lines().enumerate() {
        let line_no = idx + 1;
        if line.contains("BEGIN PRIVATE KEY")
            || line.contains("BEGIN RSA PRIVATE KEY")
            || line.contains("BEGIN OPENSSH PRIVATE KEY")
        {
            findings.push(SecretFinding {
                rel_path: rel_path.to_string(),
                rule: "Private Key Block".to_string(),
                line: line_no,
            });
        } else if line.contains("ghp_") || line.contains("github_pat_") {
            findings.push(SecretFinding {
                rel_path: rel_path.to_string(),
                rule: "GitHub Personal Access Token".to_string(),
                line: line_no,
            });
        } else if line.contains("AKIA") && line.len() >= 20 {
            findings.push(SecretFinding {
                rel_path: rel_path.to_string(),
                rule: "AWS Access Key Prefix".to_string(),
                line: line_no,
            });
        } else if (line.contains("postgres://")
            || line.contains("mysql://")
            || line.contains("mongodb://"))
            && line.contains('@')
            && line.contains(':')
        {
            findings.push(SecretFinding {
                rel_path: rel_path.to_string(),
                rule: "Database Connection String with Credentials".to_string(),
                line: line_no,
            });
        }
    }
    findings
}
