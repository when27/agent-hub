#![forbid(unsafe_code)]

//! Native port of `passageTokens` from `src/search-store.js`. The contentless
//! FTS index stores SHA-256 digests of lowercased compound and split tokens.

use crate::{LineRange, Passage, PassageTokensInput, PassageTokensResult};
use rayon::prelude::*;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::sync::OnceLock;

const TOKEN_BUDGET: usize = 32768;
const WINDOW_LINES: usize = 48;
const MAX_PASSAGES: usize = 256;
const MAX_PARTS: usize = 12;
const DIGEST_HEX_CHARS: usize = 24;

fn token_regex() -> &'static Regex {
    static EXPRESSION: OnceLock<Regex> = OnceLock::new();
    EXPRESSION.get_or_init(|| Regex::new(r"[\p{L}\p{N}_]+").expect("valid token regex"))
}

/// Split first `sections` (or 48-line windows) of `text` into digested token passages.
pub fn passage_tokens(
    name: &str,
    text: &str,
    sections: Option<&[LineRange]>,
) -> PassageTokensResult {
    let lines: Vec<&str> = text.split('\n').collect();
    let fallback_ranges;
    let ranges: &[LineRange] = match sections {
        Some(sections) if !sections.is_empty() => sections,
        _ => {
            let count = lines.len().div_ceil(WINDOW_LINES);
            fallback_ranges = (0..count)
                .map(|index| LineRange {
                    start_line: (index * WINDOW_LINES + 1) as u32,
                    end_line: ((index + 1) * WINDOW_LINES).min(lines.len()) as u32,
                })
                .collect::<Vec<_>>();
            &fallback_ranges
        }
    };
    let mut passages = Vec::new();
    let mut budget = TOKEN_BUDGET;
    for range in ranges.iter().take(MAX_PASSAGES) {
        if budget == 0 {
            break;
        }
        let start = (range.start_line.saturating_sub(1) as usize).min(lines.len());
        let end = (range.end_line as usize).min(lines.len());
        let body = if start < end {
            lines[start..end].join("\n")
        } else {
            String::new()
        };
        let combined = format!("{name}\n{body}");
        let tokens = hashes(&combined, budget);
        budget = budget.saturating_sub(tokens.len());
        if !tokens.is_empty() {
            passages.push(Passage {
                start_line: range.start_line,
                end_line: range.end_line,
                words: tokens.join(" "),
            });
        }
    }
    let limited = budget == 0 || ranges.len() > MAX_PASSAGES;
    PassageTokensResult { passages, limited }
}

/// Run `passage_tokens` for a batch of files in parallel.
pub fn passage_tokens_batch(inputs: &[PassageTokensInput]) -> Vec<PassageTokensResult> {
    inputs
        .par_iter()
        .map(|input| passage_tokens(&input.name, &input.text, input.sections.as_deref()))
        .collect()
}

fn hashes(text: &str, max: usize) -> Vec<String> {
    let mut result = Vec::new();
    if max == 0 {
        return result;
    }
    for matched in token_regex().find_iter(text) {
        let token = matched.as_str();
        result.push(digest_word(token));
        let parts = split_word_parts(token);
        if parts.len() > 1 {
            for part in parts.iter().take(MAX_PARTS) {
                result.push(digest_word(part));
            }
        }
        if result.len() >= max {
            break;
        }
    }
    result.truncate(max);
    result
}

fn split_word_parts(token: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start: Option<usize> = None;
    let mut previous: Option<char> = None;
    for (index, ch) in token.char_indices() {
        let camel_boundary = matches!(
            previous,
            Some(prev) if (prev.is_ascii_lowercase() || prev.is_ascii_digit())
                && ch.is_ascii_uppercase()
        );
        if ch == '_' {
            if let Some(begin) = start.take() {
                parts.push(&token[begin..index]);
            }
        } else {
            if camel_boundary && let Some(begin) = start.take() {
                parts.push(&token[begin..index]);
            }
            if start.is_none() {
                start = Some(index);
            }
        }
        previous = Some(ch);
    }
    if let Some(begin) = start {
        parts.push(&token[begin..]);
    }
    parts
}

fn digest_word(word: &str) -> String {
    let lower = word.to_lowercase();
    let digest = Sha256::digest(lower.as_bytes());
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(DIGEST_HEX_CHARS);
    for byte in &digest[..DIGEST_HEX_CHARS / 2] {
        out.push(char::from(HEX[usize::from(byte >> 4)]));
        out.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn range(start_line: u32, end_line: u32) -> LineRange {
        LineRange {
            start_line,
            end_line,
        }
    }

    fn words(result: &PassageTokensResult, index: usize) -> Vec<&str> {
        result.passages[index].words.split(' ').collect()
    }

    #[test]
    fn digests_match_node_sha256_prefix() {
        assert_eq!(digest_word("hello"), "2cf24dba5fb0a30e26e83b2a");
        assert_eq!(
            digest_word("HELLO"),
            "2cf24dba5fb0a30e26e83b2a",
            "digests lower-case words first"
        );
    }

    #[test]
    fn passage_tokens_matches_node_reference_output() {
        let result = passage_tokens("x.js", "hello world", None);
        assert!(!result.limited);
        assert_eq!(result.passages.len(), 1);
        assert_eq!(result.passages[0].start_line, 1);
        assert_eq!(result.passages[0].end_line, 1);
        assert_eq!(
            result.passages[0].words,
            "2d711642b726b04401627ca9 16cedf80ade01c62bdd1ae93 \
             2cf24dba5fb0a30e26e83b2a 486ea46224d1bb4fb680f34f"
        );
        assert_eq!(
            words(&result, 0),
            vec![
                "2d711642b726b04401627ca9",
                "16cedf80ade01c62bdd1ae93",
                "2cf24dba5fb0a30e26e83b2a",
                "486ea46224d1bb4fb680f34f",
            ]
        );

        let empty = passage_tokens("", "", None);
        assert!(!empty.limited);
        assert!(empty.passages.is_empty());

        let sectioned = passage_tokens("name", "line1\nline2", Some(&[range(1, 2)]));
        assert!(!sectioned.limited);
        assert_eq!(sectioned.passages.len(), 1);
        assert_eq!(
            sectioned.passages[0].words,
            "82a3537ff0dbce7eec35d69e 815750a4587b9b61012eae24 cc8fda49721ac478ed8b2336"
        );
    }

    #[test]
    fn camel_and_snake_case_compound_tokens_keep_parts() {
        let result = passage_tokens("refreshWorkerPool", "snake_case_name", None);
        let tokens = words(&result, 0);
        let compound = digest_word("refreshWorkerPool");
        assert_eq!(tokens[0], compound);
        assert_eq!(tokens[1], digest_word("refresh"));
        assert_eq!(tokens[2], digest_word("Worker"));
        assert_eq!(tokens[3], digest_word("Pool"));
        assert!(tokens.contains(&digest_word("snake").as_str()));
        assert!(tokens.contains(&digest_word("case").as_str()));
        assert!(tokens.contains(&digest_word("name").as_str()));
        assert!(tokens.contains(&digest_word("snake_case_name").as_str()));
    }

    #[test]
    fn part_split_caps_at_twelve_parts() {
        let token = "aAbAcAdAeAfAgAhAiAjAkAlAmAnAo";
        let result = passage_tokens("", token, None);
        let tokens = words(&result, 0);
        assert_eq!(tokens.len(), 1 + MAX_PARTS);
        assert_eq!(tokens[0], digest_word(token));
        assert_eq!(tokens[1], digest_word("a"));
        assert_eq!(tokens[MAX_PARTS], digest_word("Al"));
    }

    #[test]
    fn fallback_windows_cover_forty_eight_lines() {
        let text = (1..=97)
            .map(|line| format!("w{line}"))
            .collect::<Vec<_>>()
            .join("\n");
        let result = passage_tokens("f.js", &text, None);
        assert!(!result.limited);
        assert_eq!(result.passages.len(), 3);
        assert_eq!(
            (result.passages[0].start_line, result.passages[0].end_line),
            (1, 48)
        );
        assert_eq!(
            (result.passages[1].start_line, result.passages[1].end_line),
            (49, 96)
        );
        assert_eq!(
            (result.passages[2].start_line, result.passages[2].end_line),
            (97, 97)
        );
    }

    #[test]
    fn empty_text_has_one_fallback_range_and_no_passages() {
        let with_name = passage_tokens("x.js", "", None);
        assert!(!with_name.limited);
        assert_eq!(with_name.passages.len(), 1);
        assert_eq!(words(&with_name, 0).len(), 2);

        let without_tokens = passage_tokens("", "", None);
        assert!(!without_tokens.limited);
        assert!(without_tokens.passages.is_empty());
    }

    #[test]
    fn zero_start_line_is_handled_safely() {
        let result = passage_tokens("x.js", "first\nsecond", Some(&[range(0, 2)]));
        assert_eq!(result.passages.len(), 1);
        assert_eq!(result.passages[0].start_line, 0);
        assert_eq!(result.passages[0].end_line, 2);
        assert_eq!(words(&result, 0).len(), 4);
        let same_body = passage_tokens("x.js", "first\nsecond", Some(&[range(1, 2)]));
        assert_eq!(words(&result, 0), words(&same_body, 0));
    }

    #[test]
    fn more_than_256_ranges_sets_limited() {
        let sections: Vec<LineRange> = (0..257).map(|index| range(index + 1, index + 1)).collect();
        let result = passage_tokens("x.js", "word", Some(&sections));
        assert!(result.limited);
        assert_eq!(result.passages.len(), MAX_PASSAGES);
    }

    #[test]
    fn token_budget_stops_and_sets_limited() {
        let text = (0..40000)
            .map(|index| format!("token{}", index))
            .collect::<Vec<_>>()
            .join(" ");
        let result = passage_tokens("x.js", &text, None);
        assert!(result.limited);
        let total: usize = result
            .passages
            .iter()
            .map(|passage| passage.words.split(' ').count())
            .sum();
        assert_eq!(total, TOKEN_BUDGET);
    }

    #[test]
    fn batch_matches_single_calls() {
        let inputs = vec![
            PassageTokensInput {
                name: "a.js".to_string(),
                text: "alpha beta".to_string(),
                sections: None,
            },
            PassageTokensInput {
                name: "b.js".to_string(),
                text: "gamma".to_string(),
                sections: Some(vec![range(1, 1)]),
            },
        ];
        let batch = passage_tokens_batch(&inputs);
        assert_eq!(batch.len(), 2);
        assert_eq!(
            batch[0].passages[0].words,
            passage_tokens("a.js", "alpha beta", None).passages[0].words
        );
        assert_eq!(
            batch[1].passages[0].words,
            passage_tokens("b.js", "gamma", Some(&[range(1, 1)])).passages[0].words
        );
    }
}
