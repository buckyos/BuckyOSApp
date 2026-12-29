//! Names of downloaded files, changed only as far as the chosen folder needs it. The rules are those of the
//! WebSDK's `portable_name.ts` (buckyos `buckyos_api::portable_name`).

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

/// UTF-8 bytes.
const MAX_NAME_BYTES: usize = 255;
const PART: &str = ".part";

/// What the chosen folder does not hold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rules {
    /// Names Windows refuses: characters like `:`, device names, a dot at the end.
    pub strict: bool,
    /// Two names that differ only by case or Unicode form.
    pub fold: bool,
}

/// A name of the server that could lead out of the folder it is in.
pub fn is_refused(name: &str) -> bool {
    matches!(name, "" | "." | "..") || name.contains(|ch: char| ch == '/' || ch == '\0' || std::path::is_separator(ch))
}

fn is_reserved(ch: char) -> bool {
    (ch as u32) < 0x20 || ch == '\u{7f}' || "<>:\"/\\|?*".contains(ch)
}

fn is_device(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end_matches(' ').to_ascii_uppercase();
    if ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str()) {
        return true;
    }
    let number = stem.strip_prefix("COM").or_else(|| stem.strip_prefix("LPT"));
    number.is_some_and(|number| matches!(number, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

fn is_portable(name: &str) -> bool {
    !is_refused(name) && !name.contains(is_reserved) && !name.ends_with([' ', '.']) && !is_device(name) && name.len() <= MAX_NAME_BYTES
}

fn split_extension(name: &str) -> (&str, &str) {
    match name.rfind('.') {
        Some(at) if at > 0 && name.len() - at <= 16 => name.split_at(at),
        _ => (name, ""),
    }
}

/// At most `max` bytes of `name`, without a space or dot at the end.
fn cut(name: &str, max: usize) -> &str {
    let mut end = max.min(name.len());
    while !name.is_char_boundary(end) {
        end -= 1;
    }
    name[..end].trim_end_matches([' ', '.'])
}

/// `portable_name::fix`, except that a name that is only not in NFC stays as it is: every system holds it.
fn fix(name: &str) -> String {
    if is_portable(name) {
        return name.to_string();
    }
    let mut fixed: String = name.nfc().map(|ch| if is_reserved(ch) { '_' } else { ch }).collect();
    fixed.truncate(fixed.trim_end_matches([' ', '.']).len());
    if fixed.is_empty() {
        fixed = "_".into();
    }
    if is_device(&fixed) {
        let (stem, rest) = fixed.split_at(fixed.find('.').unwrap_or(fixed.len()));
        fixed = format!("{}_{rest}", stem.trim_end_matches(' '));
    }
    if fixed.len() > MAX_NAME_BYTES {
        let (stem, extension) = split_extension(&fixed);
        let stem = cut(stem, MAX_NAME_BYTES - extension.len());
        fixed = if stem.is_empty() { cut(&fixed, MAX_NAME_BYTES).to_string() } else { format!("{stem}{extension}") };
    }
    fixed
}

/// `name`, `name (2)`, `name (3)`…, the number before the extension.
fn numbered(name: &str, number: usize) -> String {
    if number < 2 {
        return name.to_string();
    }
    let (stem, extension) = split_extension(name);
    let suffix = format!(" ({number})");
    format!("{}{suffix}{extension}", cut(stem, MAX_NAME_BYTES - extension.len() - suffix.len()))
}

/// What a top item is called until all of it is there.
pub fn part(name: &str) -> String {
    format!("{}{PART}", cut(name, MAX_NAME_BYTES - PART.len()))
}

/// The names given out in one folder.
pub struct Names {
    rules: Rules,
    taken: HashSet<String>,
}

impl Names {
    pub fn new(rules: Rules) -> Self {
        Self { rules, taken: HashSet::new() }
    }

    fn key(&self, name: &str) -> String {
        if self.rules.fold { name.nfc().collect::<String>().to_lowercase() } else { name.to_string() }
    }

    pub fn is_free(&self, name: &str) -> bool {
        !self.taken.contains(&self.key(name))
    }

    pub fn take(&mut self, name: &str) {
        self.taken.insert(self.key(name));
    }

    /// The names to try for one of the server's, the best first.
    pub fn candidates(&self, name: &str) -> impl Iterator<Item = String> {
        let name = if self.rules.strict { fix(name) } else { name.to_string() };
        (1..).map(move |number| numbered(&name, number))
    }

    /// The name one of the server's gets here.
    pub fn give(&mut self, name: &str) -> String {
        let name = self.candidates(name).find(|name| self.is_free(name)).unwrap_or_default();
        self.take(&name);
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WINDOWS: Rules = Rules { strict: true, fold: true };
    const LINUX: Rules = Rules { strict: false, fold: false };

    fn give(rules: Rules, names: &[&str]) -> Vec<String> {
        let mut given = Names::new(rules);
        names.iter().map(|name| given.give(name)).collect()
    }

    /// The cases of `tests/portable_name_vectors.json` in buckyos and the WebSDK that tell the rules apart.
    #[test]
    fn names_windows_refuses_are_changed_as_the_websdk_does() {
        for (name, fixed) in [
            ("报告.pdf", "报告.pdf"),
            ("a:b?.txt", "a_b_.txt"),
            ("trailing. ", "trailing"),
            ("con", "con_"),
            ("NUL.txt", "NUL_.txt"),
            ("com1.tar.gz", "com1_.tar.gz"),
            ("COM0", "COM0"),
            ("lpt¹", "lpt¹_"),
            ("...", "_"),
            ("tab\there", "tab_here"),
        ] {
            assert_eq!(fix(name), fixed, "{name:?}");
        }
        let long = format!("{}.jpeg", "字".repeat(100));
        assert_eq!(fix(&long), format!("{}.jpeg", "字".repeat(83)));
    }

    #[test]
    fn only_what_the_folder_cannot_hold_is_changed() {
        assert_eq!(give(LINUX, &["a:b", "Readme.md", "README.md"]), ["a:b", "Readme.md", "README.md"]);
        assert_eq!(give(WINDOWS, &["a:b", "a_b", "Readme.md", "README.md"]), ["a_b", "a_b (2)", "Readme.md", "README (2).md"]);
        assert_eq!(give(WINDOWS, &["e\u{301}.txt", "\u{e9}.txt"]), ["e\u{301}.txt", "\u{e9} (2).txt"]);
        assert_eq!(give(LINUX, &["docs", "docs", "docs"]), ["docs", "docs (2)", "docs (3)"]);
    }

    #[test]
    fn longer_names_still_fit() {
        let name = format!("{}.txt", "a".repeat(251));
        assert_eq!(part(&name).len(), MAX_NAME_BYTES);
        let given = give(LINUX, &[&name, &name]);
        assert_eq!(given[1].len(), MAX_NAME_BYTES);
        assert!(given[1].ends_with("a (2).txt"));
        assert_eq!(part("docs"), "docs.part");
    }

    #[test]
    fn names_that_lead_elsewhere_are_refused() {
        for name in ["", ".", "..", "a/b", "/etc", "a\0"] {
            assert!(is_refused(name), "{name:?}");
        }
        assert_eq!(is_refused("a\\b"), cfg!(windows));
        assert!(!is_refused("..."));
    }
}
