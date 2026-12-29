use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};

use ignore::overrides::OverrideBuilder;
use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;

use crate::{
    format_entry_path, is_vcs_dir_name, metadata_mtime_parts, normalize_display_root,
    path_has_vcs_component, resolve_threads, resolve_vcs_dirs, to_walk_path, CancelState,
};

#[napi(object)]
pub struct NativeGlobOptions {
    pub root: String,
    pub pattern: String,
    pub include_ignored: Option<bool>,
    pub case_insensitive: Option<bool>,
    pub vcs_dirs: Option<Vec<String>>,
    pub timeout_ms: Option<u32>,
    pub threads: Option<u32>,
    pub require_git: Option<bool>,
}

#[napi(object)]
pub struct NativeGlobResult {
    pub aborted: bool,
    pub timed_out: bool,
    pub error: Option<String>,
    pub traversal_warning: Option<String>,
    pub paths: Vec<String>,
}

fn brace_contains_slash(pattern: &str) -> bool {
    let mut in_brace = false;
    let mut escaped = false;
    for ch in pattern.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' => escaped = true,
            '{' => in_brace = true,
            '}' => in_brace = false,
            '/' if in_brace => return true,
            _ => {}
        }
    }
    false
}

fn compute_glob_max_depth(raw_pattern: &str) -> Option<usize> {
    let pattern = raw_pattern.strip_prefix('/').unwrap_or(raw_pattern);
    if !pattern.starts_with('!')
        && !brace_contains_slash(pattern)
        && !pattern.contains("**")
        && (pattern == "*" || pattern.contains('/'))
    {
        Some(pattern.split('/').count())
    } else {
        None
    }
}

struct BatchFlusher {
    shared: Arc<Mutex<Vec<(u64, u32, String)>>>,
    local: Vec<(u64, u32, String)>,
}

impl BatchFlusher {
    fn new(shared: Arc<Mutex<Vec<(u64, u32, String)>>>) -> Self {
        Self {
            shared,
            local: Vec::with_capacity(256),
        }
    }

    fn push(&mut self, item: (u64, u32, String)) {
        self.local.push(item);
        if self.local.len() >= 256 {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.local.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.shared.lock() {
            guard.append(&mut self.local);
        }
    }
}

impl Drop for BatchFlusher {
    fn drop(&mut self) {
        self.flush();
    }
}

pub(crate) fn execute_glob(
    options: &NativeGlobOptions,
    cancelled: Arc<AtomicBool>,
) -> NativeGlobResult {
    let cancel = CancelState::new(cancelled, options.timeout_ms);
    if cancel.is_cancelled() {
        return NativeGlobResult {
            aborted: true,
            timed_out: false,
            error: None,
            traversal_warning: None,
            paths: Vec::new(),
        };
    }

    let walk_root = to_walk_path(&options.root);
    let display_root = normalize_display_root(&options.root);
    match std::fs::metadata(&walk_root) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => {
            return NativeGlobResult {
                aborted: false,
                timed_out: false,
                error: Some(format!("{} is not a directory", options.root)),
                traversal_warning: None,
                paths: Vec::new(),
            };
        }
        Err(err) => {
            return NativeGlobResult {
                aborted: false,
                timed_out: false,
                error: Some(format!("{}: {err}", options.root)),
                traversal_warning: None,
                paths: Vec::new(),
            };
        }
    }

    let vcs_dirs = Arc::new(resolve_vcs_dirs(options.vcs_dirs.clone()));
    let case_insensitive = options.case_insensitive.unwrap_or(cfg!(windows));
    let mut overrides_builder = OverrideBuilder::new(&walk_root);
    if let Err(err) = overrides_builder.case_insensitive(case_insensitive) {
        return NativeGlobResult {
            aborted: false,
            timed_out: false,
            error: Some(format!("error: invalid glob configuration: {err}")),
            traversal_warning: None,
            paths: Vec::new(),
        };
    }
    if let Err(err) = overrides_builder.add(&options.pattern) {
        return NativeGlobResult {
            aborted: false,
            timed_out: false,
            error: Some(format!("error: invalid glob '{}': {err}", options.pattern)),
            traversal_warning: None,
            paths: Vec::new(),
        };
    }
    let pattern_override = match overrides_builder.build() {
        Ok(o) => o,
        Err(err) => {
            return NativeGlobResult {
                aborted: false,
                timed_out: false,
                error: Some(format!("error: invalid glob '{}': {err}", options.pattern)),
                traversal_warning: None,
                paths: Vec::new(),
            };
        }
    };

    let include_ignored = options.include_ignored.unwrap_or(false);
    let require_git = options.require_git.unwrap_or(false);
    if path_has_vcs_component(&walk_root, &vcs_dirs) {
        return NativeGlobResult {
            aborted: false,
            timed_out: false,
            error: None,
            traversal_warning: None,
            paths: Vec::new(),
        };
    }
    let has_whitelist = pattern_override.num_whitelists() > 0;
    let mut wb = WalkBuilder::new(&walk_root);
    wb.hidden(false)
        .threads(resolve_threads(options.threads))
        .max_depth(compute_glob_max_depth(&options.pattern));
    if !has_whitelist {
        wb.overrides(pattern_override.clone());
    }
    if include_ignored {
        wb.ignore(false)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .parents(false);
    } else {
        wb.standard_filters(true)
            .hidden(false)
            .require_git(require_git)
            .add_custom_ignore_filename(".rgignore");
    }
    let vcs_filter = Arc::clone(&vcs_dirs);
    wb.filter_entry(move |entry| {
        if entry.depth() > 0 && is_vcs_dir_name(entry.file_name(), &vcs_filter) {
            return false;
        }
        true
    });

    let results: Arc<Mutex<Vec<(u64, u32, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let warnings: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let walk_root_arc = Arc::new(walk_root);
    let display_root_arc = Arc::new(display_root);
    let file_matcher = if has_whitelist {
        Some(Arc::new(pattern_override))
    } else {
        None
    };

    wb.build_parallel().run(|| {
        let cancel = cancel.clone();
        let results = Arc::clone(&results);
        let warnings = Arc::clone(&warnings);
        let walk_root = Arc::clone(&walk_root_arc);
        let display_root = Arc::clone(&display_root_arc);
        let file_matcher = file_matcher.clone();
        let mut batch = BatchFlusher::new(Arc::clone(&results));
        let mut ops: u32 = 0;

        Box::new(move |entry_res| {
            if cancel.is_stopped_fast() {
                batch.flush();
                return WalkState::Quit;
            }
            let tick = ops;
            ops = tick.wrapping_add(1);
            if (tick & 63) == 63 && cancel.poll_deadline() {
                batch.flush();
                return WalkState::Quit;
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(err) => {
                    if let Ok(mut w) = warnings.lock() {
                        if w.len() < 16 {
                            w.push(err.to_string());
                        }
                    }
                    return WalkState::Continue;
                }
            };
            if entry.depth() == 0 {
                return WalkState::Continue;
            }
            if !entry.file_type().map_or(false, |ft| ft.is_file()) {
                return WalkState::Continue;
            }
            if let Some(ref matcher) = file_matcher {
                if !matcher.matched(entry.path(), false).is_whitelist() {
                    return WalkState::Continue;
                }
            }
            let md = entry.metadata().ok();
            let (secs, nanos) = metadata_mtime_parts(md.as_ref());
            let disp = format_entry_path(&walk_root, &display_root, entry.path());
            batch.push((secs, nanos, disp));
            WalkState::Continue
        })
    });

    let aborted = cancel.is_cancelled();
    if aborted {
        return NativeGlobResult {
            aborted: true,
            timed_out: false,
            error: None,
            traversal_warning: None,
            paths: Vec::new(),
        };
    }
    let timed_out = cancel.is_timed_out();

    let mut collected = results
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default();
    collected.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| a.2.cmp(&b.2))
    });
    let paths = collected.into_iter().map(|(_, _, p)| p).collect();
    let traversal_warning = warnings
        .lock()
        .ok()
        .and_then(|g| if g.is_empty() { None } else { Some(g.join("\n")) });

    NativeGlobResult {
        aborted: false,
        timed_out,
        error: None,
        traversal_warning,
        paths,
    }
}
