/// Result of line-level three-way merge between Base, Local, and Remote.
#[derive(Debug, PartialEq, Eq)]
pub enum ThreeWayOutcome {
    Merged(String),
    Conflict,
}

/// Conservative line-level 3-way merge:
/// Auto-merges only when changed line regions are strictly non-overlapping;
/// otherwise reports Conflict so Noteva never injects `<<<<<<<` into Markdown prose.
pub fn three_way_merge(base: &str, local: &str, remote: &str) -> ThreeWayOutcome {
    if local == remote {
        return ThreeWayOutcome::Merged(local.to_string());
    }
    if local == base {
        return ThreeWayOutcome::Merged(remote.to_string());
    }
    if remote == base {
        return ThreeWayOutcome::Merged(local.to_string());
    }

    let base_lines: Vec<&str> = base.lines().collect();
    let local_lines: Vec<&str> = local.lines().collect();
    let remote_lines: Vec<&str> = remote.lines().collect();

    // Only auto-merge cleanly when line count stays aligned or appends are disjoint.
    let local_range = changed_span(&base_lines, &local_lines);
    let remote_range = changed_span(&base_lines, &remote_lines);

    match (local_range, remote_range) {
        (Some((l_start, l_end_base, l_end_new)), Some((r_start, r_end_base, r_end_new))) => {
            if l_end_base <= r_start {
                let mut out: Vec<&str> = Vec::new();
                out.extend_from_slice(&base_lines[..l_start]);
                out.extend_from_slice(&local_lines[l_start..l_end_new]);
                out.extend_from_slice(&base_lines[l_end_base..r_start]);
                out.extend_from_slice(&remote_lines[r_start..r_end_new]);
                out.extend_from_slice(&base_lines[r_end_base..]);
                ThreeWayOutcome::Merged(join_preserving_trailing_nl(&out, local, remote))
            } else if r_end_base <= l_start {
                let mut out: Vec<&str> = Vec::new();
                out.extend_from_slice(&base_lines[..r_start]);
                out.extend_from_slice(&remote_lines[r_start..r_end_new]);
                out.extend_from_slice(&base_lines[r_end_base..l_start]);
                out.extend_from_slice(&local_lines[l_start..l_end_new]);
                out.extend_from_slice(&base_lines[l_end_base..]);
                ThreeWayOutcome::Merged(join_preserving_trailing_nl(&out, local, remote))
            } else {
                ThreeWayOutcome::Conflict
            }
        }
        _ => ThreeWayOutcome::Conflict,
    }
}

fn changed_span(base: &[&str], other: &[&str]) -> Option<(usize, usize, usize)> {
    let mut prefix = 0;
    while prefix < base.len() && prefix < other.len() && base[prefix] == other[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < (base.len() - prefix)
        && suffix < (other.len() - prefix)
        && base[base.len() - 1 - suffix] == other[other.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let end_base = base.len() - suffix;
    let end_other = other.len() - suffix;
    if prefix == end_base && prefix == end_other {
        None
    } else {
        Some((prefix, end_base, end_other))
    }
}

fn join_preserving_trailing_nl(lines: &[&str], local: &str, remote: &str) -> String {
    let mut text = lines.join("\n");
    if local.ends_with('\n') || remote.ends_with('\n') {
        text.push('\n');
    }
    text
}
