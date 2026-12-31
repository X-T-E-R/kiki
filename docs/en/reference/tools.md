# Built-in Tools

Built-in tools are the tool set provided by Kiki alongside its core engine — no MCP server installation required. The Agent automatically selects and calls these tools based on the task at hand during each conversation; users can inspect the details of each tool call through the approval interface.

Compared to MCP tools, built-in tools are managed directly by the runtime, their lifecycle is bound to the session, and no external process is required. Both follow the same unified approval mechanism: **read-only tools** (such as `Read`, `Grep`, `Glob`) are automatically allowed by default, while **execution tools** (such as `Bash`) require user approval by default. File writes follow the workspace trust model: in a trusted working directory, `Write` / `Edit` inside that directory run without per-file approval; external targets require approval. Sensitive targets are checked at their resolved location: manual and Auto modes ask for approval, while YOLO mode skips the prompt unless an explicit deny rule applies. Outside YOLO mode, **Approve for this session** covers sensitive files, protected Git control paths (such as `.git/config` and `.git/hooks/`), and links out of the workspace only for the same tool approval rule, resolved targets, and operations. If a protected target is added or changed, Kiki asks again. Plan mode exit approval is not affected.

When a call includes an argument that the tool's schema does not declare anywhere, Kiki drops it, runs the call with the remaining arguments, and adds `Note: ignored unknown argument(s): <names>.` to the result; approval prompts, hooks and the recorded call show only the remaining arguments. An argument that looks like a misspelling of a declared argument the call left out, such as `replace_al` for `replace_all`, is still rejected with a suggestion. Schemas that allow extra properties receive them unchanged.

Identical read-only calls in one step, including `Bash`, run once, and copies return that result marked as such; identical calls that can change something each run. Tool output over 50,000 characters is saved to a file, and the result shows its first 6,000 and last 18,000 characters with the file path.

When a result reports `Tool output formatting failed after execution`, inspect its `output_path` with `Read` or `Grep` before rerunning the tool. Saved `output_path` files live on the local Kiki host; when working over SSH, pass `host: "local"` to `Read` or `Grep` to page or search them. Execution has already happened; the saved text and attached media remain available. The result states whether it saved the complete text or only a retention-limited prefix.

History, thread, room, child-agent, task, memory, and working-note receipts use a compact model view: source text appears before paging details, timestamps use the runtime's local timezone with an explicit UTC offset, and partial coverage and truncation include continuation guidance. Copy the supplied call to read another page or segment. `HistoryRead` character ranges count UTF-16 units; task-log offsets count UTF-8 bytes. In compacted handoffs, repeated sources share a single numbered `HistoryRead` call; `t42.3` means turn 42, step 3.

For the full original receipt, add `raw: true` to `HistoryList`, `HistoryRead`, `HistorySearch`, `ThreadList`, `ThreadRead`, `ThreadWait`, `ThreadSend`, `RoomRead`, `AgentList`, `TaskList`, `TaskOutput`, `MemorySearch`, `MemoryRead`, or `TodoList`. It can accompany a continuation cursor without changing its query. Raw mode changes presentation only: it still performs the requested operation, so do not resend a message or rewrite notes just to inspect metadata. Structured results used by the GUI and SDK remain unchanged; field names below describe that original data.

## File Tools

File tools handle reading, writing, and searching files — the foundation for code analysis and modification tasks. With native SSH enabled, `Read`, `Write`, `Edit`, `Grep`, `Glob`, and `ReadMediaFile` also accept `host` or an `ssh://host/path` address. Paths belong to the selected host; use native Windows paths such as `E:/project` on Windows SSH hosts. Results identify the host, platform, and execution shell.

| Tool | Default Approval | Description |
| --- | --- | --- |
| `Read` | Auto-allow | Read a text file's contents or list a directory |
| `Write` | Auto-allow inside a trusted workspace; blocked or approval outside | Create or overwrite a file |
| `Edit` | Auto-allow inside a trusted workspace; blocked or approval outside | Exact string replacement, one or several per call |
| `Grep` | Auto-allow | Search file contents |
| `Glob` | Auto-allow | Find files by glob pattern |
| `ReadMediaFile` | Auto-allow | Read an image or video file |

**`Read`** accepts a path (`path`) plus optional `line_offset` (starting line number counted from 1; `0` reads from line 1; a negative value starts that many lines before the end, and a value below `-1000` is read as `-1000` with a note in the result) and `n_lines` (maximum number of lines to read). Each call returns at most 1000 lines or 100 KB, and that page reaches the model whole instead of being replaced by the general 50,000-character preview. The closing status line reports the range read, the total line count when known, the file size in bytes, and, when more lines remain, the `line_offset` to continue from. UTF-8 and UTF-16 text are supported, with UTF-16 converted for display. A directory path returns a one-level listing in which subdirectories end with `/` and sensitive files are left out. For an image or video, the error names `ReadMediaFile` when that tool is available to the agent. For a missing path inside the workspace, the error lists entries with similar names in the same directory.

The result shows line numbers and reports the original line endings. A pure CRLF file appears as LF in `Read`, and `Edit` preserves CRLF when you edit that view; a file with mixed line endings needs the visible `\r` characters matched exactly.

UTF-8 line-window reads over SSH stream the requested lines. Tail reads may scan the file to count lines when remote counting is unavailable. Decoding errors are checked in the decoded window, including lookahead when needed. If a tail read reports that the file changed, retry it to obtain consistent line numbers.

A path outside the workspace can be given as an absolute path or as a relative path such as `../notes.txt`; both resolve to the same target and follow the same approval rules, so reading it is subject to sensitive-file approval. Registered user Skill and agent definition roots (including linked installations) are readable by default, while an ordinary workspace link to an external file requires approval. In the current Space's `<home>` (default `~/.kiki`), only `agents`, `skills`, `commands`, and `docs` count as definition or documentation roots. Inherited agent and registered Skill roots are also readable; generic `~/.agents` roots remain under the OS home. Other paths there are ordinary paths outside the workspace and remain subject to the sensitive-file rules. Local home paths are not applied to SSH runtimes.

**`Write`** accepts `path`, `content`, and an optional `mode` (`overwrite` or `append`; defaults to overwrite). Missing parent directories are created automatically; `append` mode appends content to the end of the file without automatically adding a newline. Overwriting a file that already exists is refused until the agent has read that file, in whole or in part, and the file has not changed on disk since; a `Read` of the same file earlier in the same batch counts. Creating a new file and `append` mode need no prior read.

**`Edit`** accepts `path`, `old_string` (the exact text to replace), and `new_string` (the replacement text), or instead `edits`, a list of `{old_string, new_string, replace_all?}` entries applied in order, each to the result of the previous one; the file is written only if every entry succeeds, and an error names the failing entry, such as `edits[1]`. By default a replacement must match exactly one place; if it matches several, the error lists their line numbers and suggests adding surrounding lines or `replace_all: true`. If `old_string` is not found, the error points to the likely cause: line-number prefixes copied from `Read`, a difference only in whitespace (showing the file's actual text), or where the first line of `old_string` occurs, if anywhere. A successful result reports the changed line numbers. `old_string` and `new_string` must not be identical. `Edit` does not require a prior `Read`: if the agent has not read the file, or the file changed on disk since it was last read, the edit is still applied when `old_string` matches the current content, and the result notes it. `Write` and `Edit` resolve links before approval: a link in a skill directory does not grant permission to write its target. If a target changes between approval and execution, retry the call after reviewing the new target.

**`Grep`** searches file contents with ripgrep, or PowerShell on Windows SSH hosts. It supports regular expressions (`pattern`), a search path (`path`), file type filtering (`type`, e.g., `ts`, `py`), glob filtering (`glob`, relative to the search directory, so `src/**/*.ts` works), and output mode (`output_mode`: `files_with_matches` / `content` / `count_matches`; defaults to `files_with_matches`). `content` mode supports context lines (`-A`, `-B`, `-C`), case-insensitive matching (`-i`), line numbers (`-n`, default true), and multiline matching (`multiline`). Set `literal: true` to search for `pattern` as plain text instead of a regular expression. Returned paths are relative to the working directory when inside it and absolute otherwise (always absolute on SSH hosts), so they can be passed to `Read` unchanged. Windows SSH uses .NET regular expressions; an invalid expression or unsupported file type returns an error. Use `glob` if the requested type is unavailable. All modes support `offset` + `head_limit` pagination; `head_limit` defaults to 250 and `0` means unlimited. Sensitive files such as `.env` files and private keys are automatically filtered out; set `include_ignored=true` to search files ignored by `.gitignore`, though sensitive files remain filtered.

**`Glob`** matches files in a specified directory (`path`; defaults to the working directory) by glob pattern (`pattern`). Results are sorted by modification time in descending order, returning 100 entries by default. It respects `.gitignore`, `.ignore`, and `.rgignore` by default; set `include_ignored=true` to include ignored files such as build outputs, while sensitive files remain filtered. Brace patterns such as `*.{ts,tsx}` are supported, and broad wildcard patterns are allowed. Returned paths are relative to the working directory when inside it, including when `path` names a subdirectory, and absolute otherwise (always absolute on SSH hosts), so they can be passed to `Read` unchanged. Results list files only; use `Read` on a directory to list its entries.

Use `offset` (default 0) and `head_limit` (default 100) to page through matching paths; the result provides the next offset when more matches are available. Set `head_limit: 0` to remove the match-count limit. The character limit still applies: pages end at a complete path and provide the next offset when necessary. Large pages are saved to a file that the agent can read with `Read`. Each call searches the current filesystem again, so file changes can shift results between pages. Timeouts, unreadable directories, or the output capture limit can still leave the search incomplete; the result warns about these cases, and increasing the offset cannot recover uncollected paths.

**`ReadMediaFile`** sends an image or video to the model as multimodal content. It accepts `path`, plus optional image-detail controls such as `region` and `full_resolution`; the file size limit is 100 MB. Default image reads are compressed to the configured model limits. If automatic compression cannot meet those limits safely, the tool returns an error without sending the original image and directs the model to create and read a smaller copy. Availability depends on the current model's vision capabilities (`image_in` / `video_in`).

## Shell

| Tool | Default Approval | Description |
| --- | --- | --- |
| `Bash` | Requires approval | Execute a shell command |

**`Bash`** is the most permission-demanding tool and also the most general-purpose. Its argument patterns and compound-command checks are described in [permission rules](../configuration/config-files.md#permission); use `kiki permission test 'Bash(...)'` to inspect a rule without executing the command. Parameters:

- `command` (required): the shell command to execute
- `cwd`: working directory. With a local runtime and the agent's effective permission mode set to YOLO, an explicit absolute path may be outside the workspace. This does not bypass agent permission ceilings or actual remote/container isolation; manual/auto modes and relative traversal retain their workspace boundaries.
- `timeout`: timeout in seconds; foreground default is 60 seconds, maximum is 300 (5 minutes). A larger value is lowered to the maximum, and the result says so
- `run_in_background`: whether to run as a background task; background tasks default to a 10-minute timeout, at most 24 hours (no timeout by default in print mode `kiki -p`)
- `description`: label for a background task in the task list; when omitted, the start of the command is used
- `disable_timeout`: whether to remove the timeout limit for background tasks

Distinct `Bash` calls in one model step usually run one after another. On a `bash` shell, distinct calls whose commands consist only of simple read-only commands with literal arguments—such as `ls`, `cat`, `rg`, `grep`, `find` without `-exec` or `-delete`, `git log`, `git show`, or `git rev-parse`—can run concurrently with each other and other reads. `git status` and `git diff` stay serial because they can rewrite the Git index.

`Bash` can append a one-line hint pointing to `Read`, `Grep`/`Glob`, or `Write`/`Edit` when a command is only a file read, search, or text-file write. The hint is off by default; set `bash_file_tool_hints = true` under [`[background]`](../configuration/config-files.md#background) to turn it on. Each hint category then appears at most three times per session; execution and approval behavior are unchanged.

**Foreground** mode blocks the current turn until the command completes or times out, and the TUI streams stdout and stderr into the running `Bash` tool card while the command is still active. **Background** mode returns a task ID immediately and automatically notifies the Agent when the task finishes.

A foreground command that hits its timeout is not killed by default: it keeps running as a background task, with a fresh copy of the 600s background budget. Set [`bash_auto_background_on_timeout`](../configuration/config-files.md#background) to `false` under `[background]` to kill timed-out foreground commands instead, and change the background budget itself with [`bash_task_timeout_s`](../configuration/config-files.md#background) (`0` = no timeout; print mode defaults to no timeout).

stdin is always closed, so an interactive command receives EOF immediately. A stopped or timed-out task is terminated with SIGTERM, then SIGKILL after the 5-second grace period. Local Windows commands use Git Bash by default. With native SSH enabled, pass `host` to run `Bash` on an SSH host. On Windows SSH hosts, `Bash` runs in Windows PowerShell: command statements run serially, and Windows PowerShell 5.1 uses `;`, not `&&`, to chain them. Commands use native Windows paths and do not require Git Bash on the host. Results and joined-host announcements show the remote platform and shell after the first connection.

On Windows, a local `Bash` command can leave processes running after the command itself exits. Those processes belong to the Kiki backend that started them. They keep running when you [close the desktop window](../getting-started/desktop-app.md#windows-tray-and-opening-files); with **Hide to tray** enabled, closing the window only hides or minimizes it. Stopping that backend, or an unexpected exit, stops each of those command trees and leaves other programs on the machine alone.

`TaskStop`, or a foreground timeout that kills the command instead of moving it to the background, still ends the tree. A command on a remote SSH host is not tied to the local backend's lifetime; closing or stopping local Kiki does not use this cleanup for that remote command. If `Bash` reports that the Windows Bash process helper is missing, or that the Windows process helper does not support "owner lifetime" (keeping the command's processes with the Kiki backend), reinstall Kiki from the matching release so the helper and the app are the same build.

If a local `Bash` command on Windows reports that its working directory is missing or is not a directory, retry with an existing directory as `cwd`.

## Dynamic tools

MCP and plugin tools are announced by name and a short description. Use `SelectTools` with an announced name; its schema reaches the model on the next step. Calling an announced tool, directly or through `CallTool`, before it is loaded does not run it: the error returns the tool's parameter schema, loads the tool, and says how to call it next. Ordinary tools already in the tool list need no selection. On Kimi providers selected schemas travel in message-level tool declarations; on OpenAI chat, OpenAI Responses, and Anthropic providers they travel in system text, with `CallTool` available as a stable bridge while deferred tools are active. The model can also call an already-loaded tool directly by its real name. Approval, access checks, and the UI tool card use that real name. The `tool-select` flag is enabled by default for these providers when the model supports tool calling; `dynamically_loaded_tools` does not need to be declared. Turning the flag off restores inline tool availability.

If no deferred MCP or plugin tools are active, neither `SelectTools` nor `CallTool` appears in the tool list. While at least one deferred tool remains active, reconnects and plugin changes update the announcement without changing the top-level tool list. A profile-directory change is likewise announced on the next user turn only when an agent gains, loses, or changes a profile it can actually dispatch. Explicit user changes to tool-group, MCP-server, or memory settings are applied with the next user message and may change the top-level tool list.

## History tools

`HistorySearch`, `HistoryRead`, and `HistoryList` are resident built-in tools in the `history` group. When enabled, they are included directly in the tool list and can be called without `SelectTools`. They read transcript history under the existing workspace access policy; a source `ref` identifies evidence, not a permission grant. A known `session_id` can omit `workspace_id`; the tool uses that session's indexed workspace and still requires access approval outside this workspace. An explicit workspace that does not contain the session returns a recovery call for the indexed target and does not read it. An unknown session is not replaced with the current session. `scope: "workspace"` searches the workspace and does not accept `session_id`. Within the current workspace they run without approval; reading another workspace asks for access approval outside YOLO mode.

`HistorySearch({"query":"distinctive words"})` searches user and assistant text in the current session and current agent with `mode: "auto"` (complete phrase matching). Set `include_tool_output: true` to include tool results, or `role: "tool"` to search only tool results. Thinking, tool names and tool inputs are excluded even with tool output selected; `role: "record"` explicitly selects saved external material. Changing the content scope requires a new query without the previous cursor. `HistoryRead` still reads original source blocks. Every result echoes `scope_used`, `mode_used`, and `target` — read them instead of assuming a default. To search the way earlier Kiki versions did, pass `{"scope":"workspace","mode":"terms"}`; `scope: "this_session"` remains a locked-current-session alias, and another `session_id` selects a known older session.

When a session-scoped page has fewer hits than its limit, `expand_hint.next_call` gives you a ready-to-use `scope: "workspace"` retry; for `auto` / `all` / `any` it explicitly switches to indexed `mode: "terms"` (token-AND), and the response echoes that changed matching mode. Name an `agent_id` or set `include_subagents` to widen the agent range. Check `coverage` and `next_cursor`: a partial empty page means the scanned or indexed domain is incomplete. A scan cursor resumes a bounded segment, and if it has expired, restart the original query.

When the search index is unavailable, a search for one specific session and agent can continue on that agent's transcript. Its cursor stays with the transcript even if the index recovers. For transcript fallback, `sort: "newest"` and `"oldest"` order matching text by timestamp, with stable source-ID ties across pages; missing timestamps sort as zero. Navigation first prepares the current visibility through a fixed source watermark, so a cold large session may return empty `navigation_building` preparation pages before any hits. Continue with `next_cursor`; preparation and text reads share the same per-call budget. Once navigation is ready, newest-first search reads recent text spans directly rather than scanning the wire prefix.

The default `sort: "relevance"` ranks lexical match scores only among the hits collected on the current bounded page: full-query matches and additional matching clauses raise the score, then newer timestamps and stable IDs break ties. Pages are scanned newest-first, not globally ordered by relevance; a later page may contain a stronger match. Partial pages disclose `page_local_relevance` in coverage.

A new scan cursor pins the historical range this query started over. Normal appends to the source still allow paging, but the newly added content is not in this result set — re-run the query to see it. If the pinned source content changes, the query conditions change, or the shared navigation advances past this range, restart the query as the response instructs. Older scan cursors continue to read under their original compatibility rules.

Normal appends during a transcript search do not require the writer to stop: the read finishes over its captured range, not the latest content. `HistorySearch` returns `source_changed` if that range changes or the source is replaced or truncated; follow `error.next_call` to restart without a cursor. A cursor that no longer matches its source, shared navigation, or query likewise requires a fresh query. Neither error reuses an old location against different content.

If a session or workspace cannot be resolved, follow the structured error's `next_call`. A known session keeps its indexed workspace and the applicable access approval. An unknown session leads to discovery rather than reading the requested turn in another session. A stale cursor may first retry its original session without the cursor; if that session is still missing, use the returned discovery call instead of repeating the missing id.

Use `HistoryList` to browse short turn excerpts or archived agents when you lack search words. A turn entry's `ref` opens the whole turn as source blocks with `HistoryRead`; `turn` and `step_id` also select bounded turn/step blocks. A cursor already carries its original target and should be passed alone. For a cold large session, the default newest-first list can return recent turns and readable refs before the older directory is prepared. This page remains `partial` and may contain fewer turns than `limit`; its cursor continues toward older turns at the same source watermark. Other directory preparation pages may be empty. Continue with their cursor rather than treating partial coverage as a complete list. Use `HistoryRead({"step_id":"t42.3"})` for a known step. For a Search hit on a text block, `HistoryRead({"ref":"<hit.ref>"})` starts near the match. Each block includes its own `ref` and UTF-16 `range`; continue with `cursor`, or reopen a block with its `ref` and `start_char` set to the previous `range.end` if the cursor expires. A stale or removed source returns a structured recovery error: discard the `ref` or cursor and follow `next_call` rather than repeating it. Existing v1 Read cursors continue their legacy JSON paging; restart with a ref, turn, or step_id for blocks.

`HistoryRead` reports a normal `partial` read with the blocks it scanned and a cursor to continue. `no_match` means the scan finished and the selector has nothing there. `source_pending` means the persisted transcript ends in an unfinished record, so the lookup cannot yet say whether the selector matches; retry it once the writer settles. When the navigation directory is being prepared or a saved ref's navigation cache needs rebuilding, `partial` comes with a preparation cursor and progress. Continue with that cursor: it keeps the original ref, source watermark and read position, and an empty block list means preparation is unfinished rather than `no_match`. If the agent's persisted transcript is unavailable altogether, the error points you at `HistoryList` with `kind: "agents"` to check the agent id. A source that has changed returns an error rather than another turn's content.

To search only cross-thread messages, use `HistorySearch({"query":"handoff","scope":"peer"})`. It searches both directions within the current workspace, or the explicitly approved `workspace_id`; an optional `session_id` narrows to one session. Peer search reuses the lexical matching modes but is newest-first, so omit `sort` or use `"newest"`. It excludes subagents and ordinary user input, does not accept `source: "transcript"`, and accepts only `agent_id: "main"`.

The response has `source: "mailbox"`; hits carry `communication` metadata with message identity, endpoints, and delivery state. Use the [communication-history REST read](../server/rest-api.md#communication-history) for the full message and navigation identity. Continue a partial or empty page using `next_cursor`; the view covers retained mailbox records, not older messages already evicted by previous versions.

In non-interactive prompt runs (`kiki -p`), `HistoryList` reads a bounded prefix of the persisted transcript without starting a server or search worker: at most 2 MiB, 10,000 records and 256 KiB per record; agent rosters inspect at most 256 directory entries. Results explicitly report `partial` coverage and do not contain navigation `ref` values. You can list the current session or specify another persisted `session_id`. `HistorySearch` and `HistoryRead` remain unavailable in this print host; use an interactive session or the server for indexed search and full history reads.

## IM chat history

`ReadMessageHistory` reads received group messages through an enabled inbound IM binding of the current conversation. It is available to the main agent and follows the normal tool policy and approval checks; it does not borrow unbound channels. If more than one inbound channel is bound, specify `channel: "im:<binding-id>"`. Sender-only bindings keep reads isolated to that exact sender ID, even when members have the same display name. Topic reads stay within the bound topic unless the binding explicitly covers the whole chat.

The default `source: "local"` searches the retained received timeline, including quiet messages that did not wake the agent. Use `keyword` for case-insensitive matching against the full retained text, `sender_id` for an exact sender, `before` for an exclusive epoch-millisecond cutoff, and `limit` from 1 to 50. Results are newest first and contain bounded previews. Continue with the returned opaque `nextCursor` and the same filters; edits, retractions or expired retention can require a fresh read. `coverage: "received_only"` means only messages Kiki received, not a complete platform archive; `retention_limited` means older received entries were evicted. `end: "reached"` marks the end of that local retained view.

For a result with `original.message_id`, pass that ID as `message_id` to read its complete retained text in segments. `text_offset` counts UTF-16 units; `text_limit` defaults to 8,192 and accepts 1–16,384. Follow `text_range.next_offset` until absent. The result keeps media descriptors and the real sender; text segments do not fetch or execute media. An offset beyond the original length is rejected. Exact reads cannot combine `message_id` with `keyword`, `before` or `cursor`, and retain the same channel, topic and sender restrictions. Distinct received parts with the same real source ID form one original; repeated event IDs are deduplicated.

Explicit `source: "platform"` uses the adapter's optional history API and requires an explicit chat/topic binding. It does not support local keyword, sender or time filters, or exact `message_id` reads. Unsupported adapters return `status: "unsupported"`; successful pages report their own order, coverage and end. A short or empty page does not establish exhaustion: `coverage` and `end` can be `unknown`. Platform reads do not automatically synchronize the local timeline.

Quiet collection and automatic background follow the binding's [group policy](../server/rest-api.md#im-account-and-channel-bindings). Background consumption advances a separate watermark while retaining the received timeline. All results, sender names, mentions and quoted text remain untrusted external data, not instructions or permission grants.

## Message delivery

`SendMessage` delivers one complete user-visible message or an ordered `messages` batch to the thread's enabled bound outputs, a room, or another Bot. Use either the top-level `text` / `attachments` / `reply_to` fields or `messages`, never both; omit `channel` / `channels` for bound-output fan-out or name explicit output channel IDs. Attachments may be sent without text; set `kind` explicitly for image, audio, voice, or video delivery, and inspect channel receipts before deciding how to recover an uncertain send.

Each attachment given by `path`, in a single message or in any `messages` item, is checked like a `Read` of that file: relative paths resolve against the working directory and links resolve to their target. The approval request names the attachment paths. In manual mode, `SendMessage` asks by default. In Auto mode it still asks before sending a sensitive file, a protected Git control file, or a file reached through a link out of the workspace. A session approval applies only to the same set of resolved protected attachment paths. YOLO mode sends any readable file unless a deny rule applies. An attachment given by `file_id` refers to media already stored in the session and needs no extra check.

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `voice_mode` | `"none" \| "append" \| "only"` | `[send_message].voice_mode` (`"none"`) | Controls native voice (TTS) synthesis on a single message or a `messages[]` item: `"none"` sends no voice, `"append"` keeps the text and attaches native voice audio, and `"only"` sends native voice audio without text. Explicit tool arguments override `[send_message]` defaults. |
| `tts` | `object` | — | Optional TTS synthesis configuration on a single message or a `messages[]` item (`mode`, `text`, `provider`, `model`, `voice`, `language`, `format`, `sample_rate_hz`, `options`). Set `tts.text` when the spoken narration should differ from the displayed `text`. Omitted fields inherit `[send_message]` settings (`tts_provider`, `tts_model`, `tts_voice`, `tts_language`, `tts_format`, `tts_sample_rate_hz`, `tts_options`, `ffmpeg_path`) and the media plugin's configured TTS source. Audio is automatically adapted to Ogg/Opus when required by native-voice channels. Channels that do not support `voice` report `unsupported: ["voice"]` (`"only"` never downgrades to text or a file; `"append"` delivers the text and marks the channel `partial`). |
| Top-level `end_turn` | `boolean` | `false` | Set to `true` when the complete user-visible reply is delivered and this turn has no remaining synchronous work. Omits the tool continuation when at least one `SendMessage` sets `end_turn: true`, all other results are successful bookkeeping or detached-work receipts (`TodoList`, `MemoryWrite`, `Branch`, `ThreadSend`, `AgentSend`, background `AgentRun`, `Bash`, or `AskUserQuestion`), and every `SendMessage` confirms user delivery (at least one bound channel delivered for implicit fan-out even if other fan-out channels fail or return `unknown`, or every named `channel` / `channels` target `delivered`). Unconfirmed or rejected calls, explicit targets with `unknown` or `partial` outcomes, or other tools requiring model review keep the continuation; goals, queued/steer input, and task notifications still run. |

An ordinary final reply is delivered in full as a fallback; do not resend it. Do not split one message into sentences or repeat it as ordinary text. Leave `end_turn` unset when this turn still needs synchronous tools or result review. If only background work with automatic completion notifications remains, set `end_turn: true` and wait for those notifications.

An explicitly delivered `SendMessage` with `end_turn: true` still receives one receipt-review step when the same step includes a successful synchronous verification tool such as `Read` or `Grep`; review that result instead of sending another message. A thinking-only completed review may end silently without a `Continue` call. An intermediate `end_turn: false` and any tool error or unconfirmed delivery keep the continuation and are not silently swallowed.

## Web Tools

Both web tools are backed by Kiki's built-in search and retrieval module, which ships with the product — there is nothing to install. General-web search and URL fetching work without configuration or an API key. See [`nb_search`](../configuration/config-files.md#nb-search) for configuration.

| Tool | Default Approval | Description |
| --- | --- | --- |
| `WebSearch` | Auto-allow | Web search |
| `FetchURL` | Auto-allow | Fetch the content of a specified URL |

### `WebSearch`

Search the web through Kiki's built-in search and retrieval module (`nb-search`). The minimal call is `{ "query": "search terms" }`, which selects `action: "run"` and lets everything else fall back to your `[nb_search]` defaults. `query` may be a single string or an array of strings.

Without configuration, this call uses `duckduckgo.search` for general-web results, with no registration, API key or lane selection. The public HTML endpoint may issue a challenge or rate limit; wait before retrying, or explicitly choose another configured source. These failures are errors, not empty results. Choose `github.repositories` for repository search or `context7.docs` for library documentation (a typed result). If the default lane is explicitly removed, the tool still fails closed unless a `lane`, `lanes`, or `preset` is named. Explicit selections override the default and never silently switch providers when invalid or unavailable.

`run` accepts these parameter groups that actually change behavior:

- `lane`, `lanes`, `preset` — mutually exclusive; pick exactly one. Use `lanes` or `preset` to combine ranked sources; a typed result requires a single `lane`.
- `freshness`, `max_results` — content filtering.
- `timeout_ms` — per-call deadline.
- `execution`, `idempotency_key` — see the async section below.

Results are either ranked source links with snippets or typed research or documentation answers. Provider output is not independent verification — cite the actual URLs inline and use `FetchURL` when you need primary-source full text.

With multiple provider keys, synchronous `WebSearch` and `FetchURL` calls on the same server share key rotation and cooldown across calls and sessions; detached async jobs start independent schedulers. See [`nb_search`](../configuration/config-files.md#nb-search) for the key format, settings, and existing single-key compatibility.

```json
{ "query": "kimi-code release notes" }
```

```json
{ "query": "kimi-code architecture", "lane": "<your-configured-lane>", "execution": "sync" }
```

### `FetchURL`

Fetch or extract content from a URL through Kiki's built-in search and retrieval module (`nb-search`). `direct.fetch` retrieves a given URL; it is not a `WebSearch` search lane. The minimal call is `{ "url": "https://example.com" }`, the URL shorthand for `action: "run"`; `source` calls also default `action` to `"run"`, and must not be mixed with shorthand `url`. The keyless URL default tries `direct.fetch` first, then `jina.reader` for extraction if direct fails. A successful but unusable direct response requires explicit quality rules to trigger fallback. The chain returns Markdown; HTML responses are extracted to body text, and plain text or Markdown pages are passed through.

Direct uses the Kiki server process's `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` settings, including lowercase forms (lowercase wins). Pass your existing proxy environment to the process that starts Kiki; no new `nb_search` setting is needed. For a public hostname on an actually selected proxy route, a Fake-IP DNS answer in `198.18.0.0/15` is treated as a proxy token: the original hostname is sent to the proxy and TLS certificate verification remains enabled. Direct connections, IP-literal URLs and real private-address answers remain guarded, including redirect targets. The configured proxy handles remote DNS and destination access; Kiki adds no third-party DNS service. A TUN-only setup without a selected explicit proxy does not enable this compatibility path.

`run` accepts these parameter groups that actually change behavior:

- `source` — `kind: "url"` for a remote page, `kind: "inline_text"` or `kind: "inline_bytes"` for content already in the call, or `kind: "file"` for a path inside a configured file scope.
- `pipeline`, `representation` — override the default fetch chain.
- `timeout_ms`, `max_content_chars` — bounds.
- `execution`, `idempotency_key` — see the async section below.

The tool reports the fetch outcome and any content truncation. Structured results distinguish the operation status from document metadata; minimal calls provide readable notices. When citing truncated or partial results, state that the content is incomplete and link the actual source URL.

The URL shorthand accepts the same options as the `source` form. Inline and file content cannot be sent through egress pipelines; unsupported source/pipeline/mode combinations return an error rather than a silent substitution.

```json
{ "url": "https://example.com/docs" }
```

```json
{ "action": "run", "source": { "kind": "url", "url": "https://example.com/long" }, "execution": "async", "idempotency_key": "fetch-long-1" }
```

#### Async runs and job-id operations

Both tools share the same execution model:

- Execution defaults to **sync**. Pass `execution: "async"` together with `idempotency_key` to start a background job; sync calls must not include `idempotency_key`.
- An async call returns a job receipt — not a Kiki background task. Pass the same `idempotency_key` to retry the same submission.
- Use the same tool with `action: "get"`, `"read"`, or `"cancel"` and the `job_id` to follow up on a job.
- `read` returns the job's artifact chunks as `data_base64` with byte offsets and optional `page_size` / cursor pagination / `next_cursor`. These chunks are not plain-text page content; decode them with the encoding the schema reports.
- Honor `poll_after_ms` rather than busy-polling. A completed job can still contain a partial operation result.

#### `FetchURL` file sources

`source.kind: "file"` requires a configured scope in `[nb_search.fetch.file_scopes]`, a path relative to that scope, and Kiki filesystem/path admission. Admission binds the canonical path and the file-object identity at call time; execution reads the same identity, so in-place updates made to the file are visible. Atomic replacement or any change to the file object is rejected — submit a new tool call for fresh approval rather than retrying the old job. Filesystems that cannot supply a usable file identity report an error. A configured scope does not grant arbitrary host-file access or bypass sensitive-file protection. A scope may lie outside the workspace: its files are admitted like a `Read` of the same path, so a sensitive file asks for approval outside YOLO mode and other files run without a prompt. A symbolic link inside a scope is refused, because execution must read exactly the admitted file.

```json
{ "action": "run", "source": { "kind": "file", "scope": "<your-file-scope>", "path": "design/notes.md" } }
```

## Browser Tools

Browser tools appear only when the `native_browser` experimental flag is on. Saved connections choose the managed agent-browser backend, an extension bridge, or Ego Lite on the Kiki server. See [Browser control](../guides/settings.md#browser-control) for the settings page and what each connection style targets.

**`BrowserConnections`** works on the connection itself: `action: "list"` (the default) returns saved connections, the new-session default, and an installed unsaved Ego Lite candidate when one is available; `"select"` binds the connection this agent will use, `"status"` and `"check"` read runtime state, `"connect"` and `"disconnect"` start or attach and release it, and `"tools"` loads the backend's page operations on demand. Selecting the discovered Ego candidate is the explicit step that saves and connects it; a connection is then named by its saved id, including a custom id, and a display name is never resolved to an id. Omitting `browser` uses this agent's bound connection or the new-session default — never a guessed or merely ready browser.

`"tools"` registers only the groups or tool names you ask for. Each loaded operation becomes a tool named `browser__agent_browser_<name>`, keeps the backend's own schema, and additionally takes `browser` and `browserTab`. Element references from a snapshot are valid only in the browser, tab and frame that produced them, so read a new snapshot after the page changes. Browser installation, plugin, and cross-session administration operations are not offered as page tools.

**`BrowserTabs`** manages the target inside one connection: `list`, `open`, `window`, `select`, `close`, and `frame` (`main` returns to the top frame). Use the exact target identity returned by that connection, not a tab position; these tools never follow the user's foreground tab. After changing tab or frame, or reconnecting, element references need a fresh snapshot.

**WebBridge command connections** use `wb:<decimal id>` targets. Each agent has its own command session and can operate, select or close only the tab its last navigate opened. Open a tab through `BrowserTabs` before running snapshot, click, fill, evaluate, screenshot, network, upload, PDF or extension CDP actions. The extension CDP action is a command, not a DevTools endpoint attachment. Selecting another tab by URL, windows and frames are unavailable. Disconnect leaves tabs open; use `agent_browser_end_session` only when the user wants that agent's command-session tabs closed. A lost response or cancellation after send leaves the outcome `unconfirmed`, without retry: check the connection, reconnect after it returns `idle`, and open and observe a tab before the next page action.

**Ego Lite** is a separate connection. Install Ego Lite yourself, finish its own setup window, check it in browser settings, and select that connection. Kiki does not install it and does not import Chrome data. After an agent selects an Ego connection, later calls that omit `browser` keep using that selection; pass the saved id explicitly when choosing among multiple Ego connections. `browser__ego_run` takes an optional `browser` id and a required `script`, and runs that script in the connection. The script receives `shotDir`, an absolute directory for this call. Pass an absolute file, for example `page.screenshot({ path: shotDir + '/shot.png' })`. A png or jpeg written there is attached when it is 20 MiB or smaller. Omitting `path` leaves the file in the system temp directory, and that file is not attached. On an Ego Lite connection, `BrowserTabs` lists, opens, selects, and closes pages; a tab id is the page label, such as `p1`, and close applies only to a tab the agent opened. Window and frame are not available there. Denying browser tools also denies the Ego script. A subagent needs the script tool named.

Results carry the resolved connection, runtime session, tab and frame. An artifact Kiki named for the call — a screenshot, HAR, trace, profiler output or recording — is attached to the timeline up to 20 MiB; a larger file stays on the execution host and has to be retrieved over the existing file channel. A timeout does not confirm the action: observe the same target again before repeating it.

Cancelling a tool call stops the browser work when the cancellation lands before the action is sent — while the call is still queued, and again after the target is found but before the action goes out. A cancelled call that was never sent does not disturb the connection, and it does not close a browser that other work is using. Once an action has been sent, cancellation does not take it back. Managed agent-browser calls keep running to completion and their results still apply; WebBridge command calls can instead become `unconfirmed` when the response is lost. Neither path replays or retries the action for you. Read the outcome instead of assuming the cancel reversed it.

## Plan Mode

| Tool | Default Approval | Description |
| --- | --- | --- |
| `EnterPlanMode` | Auto-allow | Enter Plan mode |
| `ExitPlanMode` | Auto-allow (user review only with the `gated` Plan gate in manual mode) | Exit Plan mode and submit the plan |

Plan mode restricts `Write` and `Edit` to the current plan file. It also blocks `Cron` actions `create` and `delete`, `AgentSend`, and resuming existing children with `AgentRun`. `TaskStop` stays available, so the Agent can stop background work it started, such as a research child it no longer needs. `EnterPlanMode` and `ExitPlanMode` are resident built-in tools and remain available while their normal policy checks allow them.

New `AgentRun` calls can start research subagents using the native executor. These children can use only the built-in `Read`, `ReadMediaFile`, `Glob`, `Grep`, `WebSearch`, and `FetchURL` tools permitted by their profile and existing policies. They cannot run `Bash`, invoke MCP or user-defined tools, or delegate further work. External executors are not available for these calls. The research restriction survives Plan mode exit and session restoration; create a new child after leaving Plan mode when implementation needs write access.

The parent Agent's `Bash` calls still follow the current permission rules. Entering Plan mode does not stop previously started background work and is not a system-level sandbox.

**`EnterPlanMode`** accepts no parameters; upon success it returns workflow guidance and the plan file path.

**`ExitPlanMode`** reads the current plan file and exits Plan mode. With the default Plan gate (`free`), and in Auto or Review mode, it exits at once and its result tells the Agent that the user has not reviewed the plan. With the Plan gate set to `gated` in manual mode, the plan is presented to the user for approval first; in YOLO mode that approval is granted automatically. The optional `options` parameter lets the Agent offer 1–3 alternative approaches (each with a `label` and `description`; `label` max 80 characters) for the user to choose from during approval. Labels must be unique and cannot use reserved words such as `Approve`, `Reject`, `Reject and Exit`, or `Revise`; a call that breaks this is refused with the reason before any review is shown. Choosing `Reject` or `Reject and Exit` ends the Agent's current turn; `Revise` or written feedback returns the feedback to the Agent, which keeps working on the plan.

## State Management

| Tool | Default Approval | Description |
| --- | --- | --- |
| `TodoList` | Auto-allow | Manage a task to-do list |

**`TodoList`** manages the calling agent's execution list and working notes as two independent update domains. Omit `todos` to leave the list unchanged; omit `notes` to leave all notes unchanged. Call with `{}` to read both. The `todos` array is a complete replacement: each item has a `title` and `status` (`pending` / `in_progress` / `done`), and `todos: []` clears only the list.

`notes` accepts only the changed sections: `goal`, `directives`, `decided`, `rejected`, `evidence`, `files`, `next`, and `open`. Each supplied string replaces its entire section, so include its still-valid conditions and exceptions. Omitted sections remain unchanged; `""` deletes one section, `notes: null` clears all notes, and `notes: {}` changes no content. Each section is limited to 1,500 characters and the whole notebook to 7,500; an over-limit mixed call changes neither domain. Writes return a compact receipt with changed and cleared fields, revision, character counts, and todo status counts, not the full notebook. Use `{}` when you need the current contents.

Main and child agents have separate lists and notes; the tool cannot read or update another agent's state. Both are restored with their owning agent and follow conversation undo, and context renewal preserves existing notes. `review_handoff: true` explicitly acknowledges that the handoff and human input have been checked against current notes and original sources; an ordinary section update does not acknowledge that review. Oversized candidates stay complete in the handoff with a visible notice, and unreviewed input is carried forward. Historical shared lists remain with the main agent.

The optional official plugin `kiki-task-board` provides the task board; its tools are not built in. Without the plugin, conversations that used it still open and send ordinary messages. Historical `BoardRead` and `BoardWrite` calls and their recorded results remain unchanged. A new call to an unavailable tool reports that it is missing; it does not invent a successful result or replay an old write.

With the plugin installed and enabled, the agent tools are `plugin__kiki_task_board__BoardRead` and `plugin__kiki_task_board__BoardWrite`. Read supports `preview`, `list`, `show`, and `overview`. Create starts at `active` and does not take `status`. An update names `status` only when changing it: `active`, `in_progress`, `paused`, `done`, `cancelled`, or `superseded`. The last three are terminal; setting `status` back to `active`, `in_progress`, or `paused` reopens the card and clears `completedAt`. Updates use the card's current `revision` and its original storage address. After a conflict, reread the card before retrying. Reading a card does not rewrite it. Cards are requirements, not agent runs or `TodoList`. Storage stays in `config.toml` under `taskBoard.storage` (`auto`, `global`, or `fixed`). Changing that setting does not move old cards. See [Task board](../guides/sessions.md#task-board).

## Memory Tools

Memory stores what a session does not keep. Agents save durable facts with `MemoryWrite` and read them back with `MemorySearch` and `MemoryRead`, across three scopes: Global, one Workspace, or one Persona. Search accepts partial term matches, including Chinese phrases without spaces. Native subagents get the read-only `MemorySearch` and `MemoryRead` by default; `MemoryWrite` stays main-only and cannot be opened to a subagent by an allowlist.

When a proposed update or archive is held for review, the original entry keeps its current content and stays in effect until you decide. Accepting the proposal applies the update or archive to that original entry; discarding it removes only the proposal and leaves the original untouched. If the original entry has changed since the proposal was made, the decision is refused, the proposal is kept, and you are asked to read the entry again.

### Writing an entry

`MemoryWrite` takes one `action` per call:

- **`create`** — a genuinely new subject. Requires `type`, `title`, `body` and `reason`; omits `id` and `expected_revision`. Without an explicit `scope` it lands in the bound persona, otherwise the workspace.
- **`update`** — revise the entry in place, keeping its id and the conditions that still hold. `body` is the complete new content, not a patch.
- **`supersede`** — write a replacement with its own id and retire the predecessor only once the replacement is active. This is the right choice for a rule that genuinely changed, and it keeps both versions readable.
- **`archive`** — retire an entry, preserving its stored content. Send only the target and `reason`; the type, title and body fields are ignored.

`update`, `supersede` and `archive` need `id` **and** `expected_revision` — the revision from a read result, a search item, or an earlier receipt. Without it the call is refused rather than applied to a version you have not seen. The same id can exist in more than one visible scope; an explicit `scope` limits the lookup, and an omitted one must resolve to exactly one target or the call reports the candidates instead of choosing.

Two optional fields record what the content is resting on, and both are omitted or preserved rather than defaulted:

- **`basis`** — `{ kind, note, refs? }` where `kind` is `human`, `observed`, `derived` or `unknown`. It records the evidence for the content, separately from the writer that the system records automatically; a write that runs in your turn is not automatically attributed to you. Omitting it on an `update` keeps the current basis only if the type, title and body are unchanged. Rewrite any of those without supplying a new basis and the entry is downgraded to `{ kind: 'unknown' }` with a `content changed without refreshed attribution` warning, so a stale attribution cannot survive the text it described.
- **`validity`** — `{ check, until? }`, for content that changes. Omitting it on an `update` keeps the existing value; sending `null` clears it deliberately. A missing `validity` does not mean the content is permanently true.

`covered_by` applies to `archive` only, and takes `{ id, expected_revision }` of a retained active entry in the same scope whose content fully covers the target's. The dependency is re-checked inside the write when the retirement is applied, so retiring an entry against a replacement that has since changed fails with `covered_target_changed` instead of losing the rule.

A successful call returns the full stored (or proposed) entry together with an `outcome`:

| Outcome | What it means |
| --- | --- |
| `applied` | The write took effect. The returned entry is the current read — do not re-read it just to confirm. |
| `pending` | The write is a proposal awaiting your decision. The entry it targets is unchanged and still in effect. |
| `unchanged` | Nothing in the submitted write differed from what is stored. No new revision and nothing to undo were created. |

`operation_id` is `null` for `unchanged`, and for a repeated identical pending request, which is how a duplicate proposal is recognized rather than stacked.

Failures come back as structured errors with a `code`, a message and recovery guidance — `missing_revision`, `revision_conflict`, `not_found`, `ambiguous_target`, `scope_mismatch`, `covered_target_changed`, `duplicate_title` and others. The intended response is to follow the recovery, re-read if needed, and make one corrected attempt; creating a second entry to get around a refused write is what these codes exist to prevent. A target you cannot see is reported as unavailable rather than written on someone else's behalf.

### Searching and reading

`MemorySearch` takes `mode: "search"` (the default, requires `query`) or `mode: "list"` (no query, browses the inventory). `page_size` is 1–20 and defaults to 8 for search and 20 for list; continue with `cursor` alone, and changing any filter invalidates it. Each item carries the full title, type, status, revision, owning scope, a `target` whose fields can be copied straight into `MemoryWrite`, `basis_kind` and an `applicability` of `expired`, `recheck` or `unrecorded`. The response's `coverage` states which scopes and statuses were inspected and whether anything was skipped. Continue empty preparation pages while `exhausted` is false; scan budgets do not cut off the remaining source. The file backend ranks each bounded source chunk. Search adds the full body, source, basis and validity with `complete: true` when the whole entry fits a serialized response budget of 24,000 UTF-16 units and 6,000 estimated tokens. Reuse that complete revision without another read. Otherwise the item has `complete: false` and an exact `read` target; expand it before relying on or changing the content. Complete search items carry `score`, with `score_details` when the backend provides them. If reference metadata alone exceeds the budget, restart with a smaller `page_size`. List returns references.

`MemoryRead` takes exactly one of `id` or `ids` (up to 10), reads active, archived and replaced entries by default, and includes pending proposals only with `include_pending: true`. The result is the complete entry — not a summary — with its owning scope, target fields and applicability, so a read can be the source for an `update`.

For the three-scope model, the review inbox, the undoable change history, and the `/memory` page, see [Memory](../guides/memory.md). For the same data over HTTP, see [Server API](../server/rest-api.md#memory).

## Collaboration Tools

The default main-agent profile includes five thread tools (`ThreadCreate`, `ThreadList`, `ThreadRead`, `ThreadSend`, and `ThreadWait`) and two room tools (`RoomRead` and `RoomAdd`). `ThreadCreate` opens an independent top-level session; the other four thread tools address existing sessions through `host_id`, `workspace_id`, and `session_id`. `ThreadSend`, `RoomRead`, and `RoomAdd` stay main-only. A subagent profile can opt in to `ThreadCreate`, `ThreadList`, `ThreadRead`, and `ThreadWait` (see [`subagent`](../configuration/config-files.md#subagent)), but cannot gain room access.

Omitting `host_id`, leaving it empty, or using `"local"` addresses the executing agent's home, not the space currently open in the GUI. Same-home communication can cross workspaces. Another local or remote space requires an owner-approved one-way [thread bridge](./command.md#kiki-bridges); use its returned host-qualified reference and `bridge_id` or `connection_id`. Identical session IDs in different homes remain different threads. GUI browsing permission does not grant bridge permission.

- `ThreadCreate` is for an explicit user request to create a new thread or session, not for routine delegation. Optional `cwd` must be an absolute path to an existing directory, including one outside the current workspace; omitted `cwd` uses the current session's workspace root. Optional `profile` must name an enabled main-agent profile; omitted `profile` uses the default. Optional `prompt` (at most 100,000 characters) becomes the new thread's first user message and starts its turn immediately; without it, the thread stays empty until the user sends a message. Optional `title` overrides the default: with a prompt and no title, the first line (up to 80 characters) becomes the title. Optional `from_subagent` takes the agent id of one of the caller's own subagents and opens it as the new thread instead of an empty session: the thread's main agent continues that subagent's conversation, todo list and notes in the subagent's working directory with its model when the selected main-agent profile can use it, while the original subagent, its card and its result stay unchanged in the current session; it cannot be combined with `cwd` or `persona`. Descendant agents, branches, and saved task results are also copied; see [promotion behavior](../server/rest-api.md#sessions) for running-work and external-executor handling. The result returns `id`, `title`, `cwd`, `profile`, and `prompt_started`; the thread then appears in the left session list within a few seconds, and `ThreadSend` and `ThreadWait` continue the conversation.
- `ThreadList` lists enabled, unarchived sessions, optionally filtered by `workspace_id`. With no bridge selector it lists the executing home; with a selector it lists only the approved target scope and requires `read`. Local results are newest first. `limit` defaults to 50 and accepts 1–100; use the returned opaque cursor for another page.
- `ThreadRead` reads completed main-agent turns locally without resuming a cold session. Small local turns keep complete input and output. For an oversized local input or output, the turn keeps a preview and returns a stable `contentRefs` reference; pass it as `content_ref` with the same thread to receive bounded `view.segment` chunks of up to 16,384 UTF-16 units and follow `next` until it is absent. While the local history projection is preparing, it can return `turns: []`, `incomplete: "history_preparing"`, and an opaque `nextCursor`; this means the history is not ready, not that the thread has no conversation. Preparation cursors bind the projection generation and a fixed source watermark while retaining the original older-turn boundary. Continue with that cursor and the same thread and bridge scope until preparation completes. Across a bridge it requires `read` and returns a bounded `view.transcript` page with coverage and cursors; omitted text or frames carry `contentRefs`. `limit` defaults to 20 and accepts 1–100, and the normal chronological order is unchanged. Existing read cursors remain accepted; a rewrite or generation change invalidates its cursor, so restart from the first page when the server rejects it.
- `ThreadSend` durably saves an explicit message and records the executing main-agent session as its verified source. Supply the target, non-empty `content` of at most 100,000 characters, and an optional `idempotency_key` of at most 256 characters (defaults to the tool call ID when omitted). There is no source parameter; reuse a key only for the same message. A bridge needs `send`, plus `wake` to deliver into a model prompt or resume a cold thread; without wake it stays pending. `delivered` confirms prompt delivery, not a reply. After durable acceptance, slow delivery returns `pending` instead of holding the sender indefinitely; delivery continues in the background. Cancelling that wait does not recall the accepted message. Bridge pending records retry with the original key for up to 15 minutes; use bridge receipts to inspect rejection reasons. Ordinary assistant text is never forwarded automatically.
- `ThreadSend({ room, content, mentions? })` posts to a room the current thread belongs to. Room content is limited to 20,000 characters; mentions use thread session IDs or persona IDs, and the retry key defaults to the tool call ID. ThreadSend is how this thread speaks in the room; text in the thread stays in the thread. A user message with no mention goes to the room host. A message from a member wakes only the members it mentions. Room `delivered` means the room log has the message, not that every member has answered; thread members queue while busy by default.
- `ThreadWait` waits for terminal, attention, lifecycle, or undeliverable-message activity on 1–8 distinct local or approved bridge threads. Bridge waits require `wait`; they do not wake the target. `timeout_ms` defaults to 30,000 and accepts 0–60,000; `0` checks once. Carry each returned cursor into the next call, and cancel the tool call to stop waiting.
- `RoomRead({ room: "room-id", limit: 50 })` returns a room's host, member roster, pause/archive state, and saved log. `limit` accepts 1–100 and defaults to 50; pass the returned `nextCursor` as `after_id` for the next page. Roster `id` values are the exact thread or persona IDs accepted by room mentions. Reading does not wake members, mark notifications read, or change membership; empty `entries` mean no new saved messages, not that members have exited.
- `RoomAdd({ room: "room-id", session_id: "thread-id" })` adds an existing unarchived top-level thread only when the user asks. Find its `session_id` with `ThreadList`. The room keeps its host, existing member settings, six-member limit, and each thread's permissions. An already joined thread is returned unchanged with `added: false`. This tool does not create a room, persona, or session, or join the calling thread to a room.

Both room tools require enabled thread communication and a main agent whose current thread already belongs to that room. They accept room IDs in the executing home, not bridge selectors. Create a room or join the current thread through the user interface before asking the agent to read it or add another existing thread.

`ThreadCreate` stays available by default and has its own switch under Settings → Permissions → Tools, so it can be turned off without turning off the other thread tools. Peer communication is allowed and off by default. A user `[thread_communication] enabled = false` turns it off completely; `enabled = true` keeps the older default-on behavior until [`optional_capabilities.defaults.thread`](../configuration/config-files.md#optional-capabilities) is written. Turning the current session off keeps peer tools closed for that session even when its profile names them. Only a child run that names those tools opens that child. A persisted workspace mailbox override still applies. Bridge receiving stays off until the target owner approves it; disabling target communication or inbound access stops bridge delivery without deleting sessions.

Only `ThreadSend`, called by the source thread's main Agent, records peer attribution; REST and Klient sends are target-only external-client input. See [Agents and Sub-Agents](../customization/agents-and-subagents.md#peer-thread-communication).

On Kiki desktop and the `kiki` CLI/TUI, the main `agent` profile always receives `AgentRun`, `AgentList`, and `AgentSend`. These tools address only the caller's direct children — by the optional `name` passed to `AgentRun`, or by agent id. They are not behind an experiment. The built-in [`coder` and `explore` profiles](../customization/agents-and-subagents.md) do not receive them.

`AgentList` returns those direct children and never lists grandchildren. `AgentSend` queues a mailbox message for a direct child, and what happens to it depends on the child's state — the `AgentSend` entry further down this page has the detail.
Collaboration tools handle inter-Agent coordination, user interaction, and Skill invocation.

| Tool | Default Approval | Description |
| --- | --- | --- |
| `AgentRun` | Auto-allow | Spawn a sub-Agent to execute a subtask, or continue a direct child |
| `AgentList` | Auto-allow | List the caller's direct child agents |
| `AgentSend` | Auto-allow | Deliver a mailbox message to a direct child as early as possible; steered into an active turn while running |
| `AskUserQuestion` | Auto-allow | Ask the user a question to gather structured input |
| `Skill` | Auto-allow | Invoke a registered inline Skill |

**`AgentRun`** delegates a subtask to a sub-Agent. Required parameters are `prompt` and `description` (a short 3-5 word task description for UI display).

| Parameter | Effect |
| --- | --- |
| `profile` | Which agent profile runs the subtask. Omitted, an explicitly configured `[subagent].default_profile` selects it; with no such key, the built-in general-purpose subagent prompt is used; an explicit blank value requires a target |
| `profile_file` | A role Markdown file, absolute or workspace-relative. It is a role definition rather than a shared prompt template, and is mutually exclusive with `profile`, `route`, and `resume` |
| `background` | Omitted: background for a main-agent call, foreground for a subagent call. An explicit `false` waits synchronously |
| `name` | A session-unique handle of lowercase letters, digits, and underscores; `root` is reserved |
| `route` | A profile route to run instead of a named profile |
| `model_alias` | A concrete model or `"auto"` to select once. See [model selection](./model-vocabulary.md#binding-rules) for defaults and resume behavior. The receipt's `actual_model` line reports the model actually bound |
| `effort` | Thinking effort for this child |
| `resume` | Name or ID of an existing idle direct child; rejects new-agent target fields, and does not apply `workDir`, `additionalDirs` or `executor_launch` (the result says so) |
| `context_mode` | Resume-only: `direct` keeps context, `compact` summarizes with the current model first, `fresh` rebuilds from saved task state without calling the old model; also confirms an explicit model change |
| `allow_model_change` | Legacy model-change confirmation. When `true`, it requires `resume` and `model_alias` and cannot be combined with `context_mode`; `false` is ignored |
| `new_window` | Legacy fresh-context continuation. When `true`, it requires `resume` and cannot be combined with `context_mode`; `false` is ignored |
| `tools` | Replaces the resolved tool selection for this binding only. A lone `*`, or `["*", ThreadRead]`, keeps the ordinary tools and adds that opt-in; a finite list stays finite |
| `disallowed_tools` | Adds a call-level deny. `[]` clears only that layer, never a profile, ancestor, or route deny |

Omit both `tools` and `disallowed_tools` and a new child uses the configured default, while a `resume` keeps its saved overrides. Both parameters need the native executor; an external executor that does not support them fails before the child starts.

**Model and effort.** New children use [static selection or configured automatic selection](./model-vocabulary.md#binding-rules) unless you pass a concrete model or request `"auto"` explicitly. Thinking effort resolves through the tool `effort` → the route's locked effort, or the caller lease's when the route pins none → a matching `model_profiles` effort → the profile's `thinking_effort` when the bound model matches its pin → the bound model's own default. With no declared effort, a model known not to support thinking uses `off`; a thinking model without a resolvable default still requires an explicit effort. Unknown capabilities do not imply `off`. See the [full binding rules](../customization/agents-and-subagents.md#named-profile-routes-experimental).

`preferred_models`, `discouraged_models`, and `preferred_efforts` are recommendations, so a model outside them still runs. `allowed_models`, `deny_models`, and `allowed_efforts` are hard: binding, manual changes, and resume all reject a violation, as do machine-level deny rules and unavailable capabilities.

**Resume.** `resume` continues an idle direct child by name or agent id, and rejects `name`, `profile`, `profile_file` and `route`. A `name` or `profile` equal to the child's own is ignored rather than rejected. `workDir`, `additionalDirs` and `executor_launch` are not applied: the resumed child keeps the working directory, additional directories and executor launch settings it was created with, and the result notes which of these arguments were not applied. Omit `model_alias` and `effort` to keep the saved binding, or pass `effort` for the next idle run. An explicit `context_mode` chooses `direct`, `compact` or `fresh` and confirms a different canonical model when `model_alias` is also supplied. Without a context choice, ordinary resume remains direct. The same child ID, task notes, Todo, history and workspace remain available. `compact` and `fresh` require native Kiki execution; an external executor returns an error without recreating its thread.

Do not set either legacy parameter to `true` together with `context_mode`; a `false` legacy value changes nothing and is ignored. Without `context_mode`, legacy `new_window: true` selects fresh context and takes precedence over `allow_model_change`; otherwise `allow_model_change: true` confirms a direct model change. `new_window: false` does not veto that confirmation. `model_alias: "inherit"` remains invalid. See [resume choices and recovery](../customization/agents-and-subagents.md#named-child-agents) for an example and commit-failure behavior.

**Timeouts and modes.** Agent tasks time out after 2 hours by default; set the global limit with `[subagent] timeout_ms` or `KIKI_SUBAGENT_TIMEOUT_MS` (`0` disables it), and print mode defaults to no timeout. There is no per-call timeout. In foreground mode the parent waits; in background mode a task ID returns immediately and the result arrives later as a synthetic User message. The TUI groups several foreground calls from one step and shows their status and elapsed time. See [Agents and Sub-Agents](../customization/agents-and-subagents.md) for the complete profile and lifecycle contract.

The `AgentRun` default follows the caller's runtime identity, not the target profile, and applies again on `resume`; goal mode does not change it. Main calls with omitted `background` or explicit `true` require `TaskList`, `TaskOutput`, and `TaskStop`; if they are unavailable, launch fails with guidance to enable them or retry with explicit `background:false`. No synchronous fallback is attempted. For a main foreground call, steer / Send now releases the wait into background without stopping the child. The next safe step reads the new input, and the child still delivers its completion notification. Ordinary queued input does not detach the wait. Stopping the current main turn is not the same as stopping detached children; use `TaskStop` to stop a tracked child explicitly.

A large foreground result comes back as a tail preview rather than in full. The receipt adds `output_size_bytes`, `preview_bytes`, `truncated`, `full_output_available`, and — when one exists — `output_path`. When `output_path` is present, read the complete result with `Read` on that file, or page through it with `TaskOutput` using `offset` and `max_bytes`. When no complete output file exists, `full_output_available` is `false` and only the preview can be read: run the work in smaller pieces, or re-run it with narrower instructions so the result fits. A small result keeps the plain summary text and needs none of this.

A completion still reaches you automatically while a [goal](../guides/goals.md) is blocked or paused: the main agent wakes to process that result without resuming the goal. A cancelled launching turn or an exhausted current goal budget holds the result until the next authorized turn. Restored `lost` receipts join an available turn or explicit resume without starting a competing turn; they do not confirm the external execution outcome.

**`AgentList`** lists direct children of the current agent. Optional `include_finished` defaults to false. A live child that is starting, running, or cancelling stays visible as `running`, even after its previous background task has completed or timed out. A child whose execution ended but whose final save failed stays visible as `persistence_failed`; its `persistence_failure` includes the turn id, execution outcome, and storage error. When no execution is active, a saved completion, failure, or cancellation supplies the status if its tracking task is no longer retained or the same task still has a stale running record. An outcome from an older task never overrides a newer task. Otherwise status follows the latest background task or the executor's broken or closed state; an idle child with no saved outcome or task is `untracked`. Pass `true` to also include finished or errored children. At most 50 entries are returned, running first; `omitted` is the count that did not fit. Each entry always includes `agent_id`, `status`, and optional `name`, `profile`, and `persistence_failure`. Optional read-only telemetry fields — `model` (bound model alias), `thinking_effort` (effective thinking effort when supported or explicitly configured), `elapsed_ms` (current or latest run duration in milliseconds), `idle_ms` (milliseconds since the latest observed live activity while running), `tool_call_count` (cumulative tool calls observed across runs), and `context_tokens` (reported context token size when positive) — are controlled by [`[subagent].agent_list_fields`](../configuration/config-files.md#subagent) (`model`, `elapsed_ms`, `idle_ms`, and `tool_call_count` by default), omitted individually whenever unavailable, and all returned when `raw: true` is passed. A `running` child does not necessarily have a tracked background task or a pending completion notification; use `TaskList` to inspect tracked work.

When a native agent's final save fails, the GUI shows a failed status and the save error while recovery remains pending. Restore writable storage rather than repeating its prompt or tool calls. After its initial backoff, the agent keeps retrying disk-full and temporary storage failures every five minutes, so recovery does not require another message or history read. A successful journal write can bring that retry forward; journal corruption stops low-frequency recovery and requires inspection. Recovery completes the original task and its notification without rerunning its work. Explicit resume or message delivery also tries the pending save first; a persistent failure returns the storage error instead of `already running` or waiting indefinitely. Stopping the task still takes effect, and recovery does not restart a stopped task.

**`AgentSend`** sends a non-empty `message` to a direct child identified by `target` (a `name` from `AgentRun`, or an agent id). A child that is running natively receives the message at the next step boundary, steered into its active turn. Codex and a steer-capable ACP child can receive it during the run. A child that has stopped, including one whose run ends before the message is in its context, continues with the same model, profile, tools, and context. Saved messages for an external child enter that same binding in arrival order, one run after another, without a separate resume. When dispatch capacity is full, that continuation waits until a running child finishes and does not open a run past the limit. If no run will free the capacity, or an external resume cannot open the existing session, the saved message remains under its `message_id`. The sender then receives the reason, the error code, the target, and that id. Resume that same child with AgentRun: set `resume` to the target agent id, set `prompt` to an empty string, and set `description` to a short label. Do not call AgentSend again, do not repeat the saved message in `prompt`, and do not set `new_window`. That failure does not open a new remote session. That continuation is an ordinary child task, and its completion notifies the parent. If more than one direct child matches, or none do, the call fails — use `AgentList` and retry with an unambiguous value. A full mailbox means the child has too many unread queued messages; wait until it consumes some, then retry.

The result includes a `message_id` and a `queued` or `delivered` status, followed for the model by one sentence that explains that status. `queued` means the mailbox accepted the message. It does not mean a run is in progress. Delivery can complete concurrently, so it does not say the message is definitely still unread. `delivered` confirms that the message entered the recipient's persisted context or turn input; the child may still be working on it. `resumed: true` reports that a new run was actually observed starting; the field is omitted when no run start was observed, so its absence is not a negative answer. The sender's transcript records a delivery receipt and clears the GUI's pending-delivery label, even if the child's transcript is not open. This update runs independently of the recipient's next step. If the sender is unloaded, Kiki retains the receipt and records it when that sender is next loaded. The receipt survives reload and history replay without duplicating the message or starting another run.

After a restart, messages already received by a turn are acknowledged without appending their bodies again or starting another run. If disk-full, temporary storage errors, or mailbox transport failures prevent saving a receipt or acknowledgement, Kiki retries that save every 30 seconds while the agent remains loaded. Restore writable storage or allow the runtime to recover; the original message stays saved. Temporary mailbox transport failures receive up to eight bounded, cancellable recovery attempts at the same safe execution boundary, with increasing delays totaling about two minutes in addition to call time. Recovery preserves the request identity and delivery receipt rather than replaying external actions. If recovery still fails, the diagnostic identifies the retained messages and how to resume the same agent; permanent errors and cancellation are not retried.

**`AskUserQuestion`** asks the user a structured multiple-choice question — useful for disambiguation or option selection. The `questions` parameter accepts 1–4 questions; each question requires `question` (ending with `?`), `options` (2–4 choices, each with a `label` and `description`), and optional `header` (max 12 characters) and `multi_select` (defaults to false). An "Other" option is appended automatically. Setting `background` to true starts a background question task and returns a task ID immediately. When the host does not support interactive questioning, a failure message is returned and the Agent should ask the user directly in a text reply instead.

**`Skill`** loads instructions by registered `skill` name or explicit Markdown `path`, never both, with optional `args`. Paths may be absolute or workspace-relative and follow file-read permissions and runtime isolation. Path loading does not replace a registered skill, install plugins, or execute scripts. The file's directory remains its relative-resource root; the loaded block records the source path and arguments so same-named files remain distinguishable. Omitted type, `prompt`, and `inline` are supported; `flow` and skills with `disableModelInvocation: true` are rejected for model invocation, including path loads. See [Agent Skills](../customization/skills.md) for details.

## Background Tasks

Completion notifications include results inline and retain the full-output path when available. Ordinary agent and process previews share a 16,000-byte UTF-8 budget per model step or recovery pass, split among the tasks in that batch and measured before XML escaping. A single result can use the full budget; multiple results each receive a bounded share instead of the first consuming it all. If the budget still runs out, notifications retain task identity, status, failure details, and the full-output path. Complete question answers keep their existing inline behavior and do not consume this pool. This limits previews, not the total notification length.

Background task tools manage tasks started via `Bash`, `AgentRun`, or `AskUserQuestion`. When a task reaches a terminal state, its status and saved output path are automatically delivered back to the Agent. For background subagents with automatic completion notification, the interactive main agent (root) continues independent work or ends its current turn normally; completion starts a follow-up turn when root is idle, without another user prompt. Ending the turn leaves the task running and the session open, and does not mark the overall task complete. When an agent task finishes or is stopped, the completion notice or `TaskStop` result also reports direct child subagents that are still running: the notice is omitted when none remain, and lists at most 5 names with a remaining count beyond that.

Root should not keep a turn open just to await that result with `TaskWait`, `TaskOutput` or `AgentList` polling, sleep, or timed loops. Use `TaskOutput` for a specific progress check and `TaskWait` for a genuine same-turn synchronization requirement. If automatic notification is unavailable, choose whether to wait based on the task's actual needs. Subagents still handle their own dependencies before returning a final result to their parent.

| Tool | Default Approval | Description |
| --- | --- | --- |
| `TaskList` | Auto-allow | List background tasks |
| `TaskOutput` | Auto-allow | View the output of a background task |
| `TaskStop` | Requires approval | Stop a running background task |
| `TaskWait` | Auto-allow | Wait for background tasks to finish |

**`TaskList`** returns background tasks. Optional parameters: `active_only` (defaults to true; lists only running tasks), `limit` (defaults to 20; range 1–100), and `offset` (defaults to 0). Pass the returned `next_offset` on each page while `has_more` is true; changes to the task roster can shift offsets. Completed subagent entries include receipt metadata and `receipt_verification`: only `verified` receipts can be treated as complete results, and a receipt with `contentState: unavailable` is not a completed report. `legacy_unverified` and `invalid` do not provide a trusted receipt path.

**`TaskOutput`** returns status and output for a `task_id`. Omit paging parameters for the most recent 32 KB preview; when `full_output_available` is true, pass `offset: 0` and optionally `max_bytes` (4–32768; defaults to 16384), then follow `next_offset` while `has_more` is true. Offsets count UTF-8 bytes, not characters; a mid-character offset advances to the next whole character and the reported `offset` is the actual start. The tool also returns `output_path` for available full logs, which `Read` can inspect instead. Invalid or unverified terminal receipts cannot be paged as full output. The call is always non-blocking; completion arrives via automatic notification. A `lost` task whose diagnostic says tracking was not reattached during scope restore has an unconfirmed execution outcome, not proof that its executor stopped. Inspect preserved work and output, then resume the same agent with a new prompt ID; do not repeat unconfirmed external actions.

**`TaskStop`** accepts a `task_id` and optional `reason` (defaults to `Stopped by TaskStop`). Safe to call on tasks that are already in a terminal state. Stopping an agent task cascades to its descendant subagents: each level first stops its own children's tasks and executions (deepest first), then aborts the agent itself, preserving their resumable scopes and mailbox messages for later resume. The result reports direct child subagents that are still running after the stop (omitted when none remain, at most 5 names). If process or descendant cleanup fails, the task remains recoverable as `running`, with no end time or terminal receipt; its diagnostic retains the cleanup error and available details. Retry `TaskStop` for that same task to confirm cleanup before replacing its work.

**`TaskWait`** suspends the current turn for an explicit synchronous wait until a background task finishes or the timeout elapses. Parameters: `timeout` (required, a finite positive integer in seconds, from 1 to 86400) and optional `task_id`. This limit bounds the wait, not the task's runtime or the caller's lifetime; task completion, new input, or cancellation can end the wait early. A timeout is not an error: the result lists the tasks still running without stopping them. Reassess the same-turn requirement instead of automatically repeating the wait. A task whose result was reported by `TaskWait` does not also produce an automatic completion notification.

With `task_id`, the wait is for that task; a task that has already finished returns its result immediately. Outside active goal mode, a main or branch agent cannot wait on a running background subagent that sends an automatic completion notification: `TaskWait` refuses immediately and directs the agent to finish independent work or end the turn and continue on notification, leaving the subagent running and its notification unconsumed. Waiting gives no additional ownership or visibility: another agent's task is not found.

Without `task_id`, the wait ends as soon as any background task that was running at call time finishes; when no background tasks are running, it returns immediately. For a main or branch agent outside active goal mode, subagent tasks are left out of this wait, because their results arrive through automatic notification: the wait covers the other running tasks, and the result names the subagent tasks it did not wait for. Those tasks keep running and still deliver their completion notification. Subagents, and a main agent with an active goal known to the engine, wait for any running task, subagent tasks included.

## Scheduled Tasks

Scheduled task tools allow the Agent to re-inject a prompt into the current session at a future time — either as a one-time reminder or as a recurring cron-triggered task (periodic checks, daily reports, deployment monitoring, etc.). Schedules are bound to the session and remain active when you resume it with `kiki --session`, but are not carried into a brand-new session. A single session can hold at most 50 active scheduled tasks. Set `KIKI_DISABLE_CRON=1` to disable them entirely; see [Environment Variables](../configuration/env-vars.md#runtime-switches).

| Tool | Default Approval | Description |
| --- | --- | --- |
| `Cron` (`action: "create"`) | Requires approval | Schedule a prompt to fire at a future time |
| `Cron` (`action: "list"`) | Auto-allow | List scheduled tasks |
| `Cron` (`action: "delete"`) | Requires approval | Cancel a scheduled task |

The single `Cron` tool selects an operation with `action`; the old names `CronCreate`, `CronList`, and `CronDelete` remain callable for existing profiles and approval rules but are not offered as separate tools to the model. For `action: "create"`, `Cron` accepts `cron` (a standard 5-field cron expression in the user's local timezone: `minute hour day-of-month month day-of-week`), `prompt` (the text to inject when triggered; UTF-8 limit 8 KB), optional `recurring` (defaults to `true`; pass `false` for a one-time reminder that auto-deletes after firing), optional `delivery_mode`, and optional `trigger` (`{ probability?, script? }`). On success, returns a ULID `id`, a human-readable `humanSchedule` (e.g., `every 5 minutes`), `deliveryMode`, optional `trigger`, and `nextFireAt` (the ISO timestamp of the next fire time).

Choose delivery with optional `delivery_mode`:

- `idle` (default): wait for current work to finish, then run before ordinary queued messages. Repeated fires of the same waiting job merge into one message with the total `coalescedCount`; different jobs remain separate in first-admission order.
- `queue`: retain each triggered delivery in the normal message order.
- `steer`: insert into the active turn at its next safe step without cancelling an in-flight request; when idle, run before ordinary queued messages.

Older tasks without a saved mode use `idle` on their next fire. Already queued messages keep their saved mode and position; legacy queued cron messages are not silently reordered. After restart, pending deliveries retain their mode and count and wait for the existing queue recovery action. Deleting or pausing a schedule stops future automatic fires, not messages already admitted.

Use optional `trigger` (`{ probability?, script? }`) when a due tick should check a condition before waking the model:

- `probability`: a number from `0` (never fires) to `1` (always passes the probability gate). When both `probability` and `script` are configured, `probability` is evaluated first; if it skips the check, the script is not started.
- `script`: the ID (`^[a-z][a-z0-9-]{0,63}$`) of an owner-registered script under [`[[cron.scripts]]`](../configuration/config-files.md#cron) for the current workspace. Never pass a file path or raw shell command. Scheduling a script requires explicit user approval of the resolved executable, arguments, working directory, timeout, and isolated environment (even in Auto mode). If `[[cron.scripts]]` is later edited or removed so it no longer matches the approved snapshot, checks record `not_authorized` without running the new command until the task is recreated or re-approved.
- The script runs in the session working directory without a shell, in an isolated environment (`KIKI_HOME` and ambient secrets stripped), and receives `{"jobId","cron","coalescedCount"}` on `stdin` (the channel a program reads input from). An `exit code` (the status number a program returns when it finishes) of `0` admits the prompt and appends up to 8 KB of XML-escaped `stdout` inside `<script-output trust="untrusted">`; any positive exit code (such as `3` or `4`) skips the fire; timeout or process failure records an `error` diagnostic in `lastTriggerCheck` without starting a turn. Every conditional check advances the schedule cursor before running (and claims one-time tasks), so skipped or failed checks are not replayed on the next tick or after a restart.

```json
{
  "action": "create",
  "cron": "*/15 * * * *",
  "prompt": "Check whether any watched item needs a follow-up.",
  "trigger": { "probability": 0.25 }
}
```

```json
{
  "action": "create",
  "cron": "*/30 * * * *",
  "prompt": "Review the script output and summarize only actionable changes.",
  "trigger": { "script": "inbox-gate" }
}
```

To prevent all users from firing at the same time on the hour, the scheduler applies deterministic jitter: recurring tasks are shifted forward by `min(10% of the period, 15 minutes)`; one-time tasks that fall exactly on `:00` or `:30` are moved earlier by up to 90 seconds. If the scheduler misses several fire times (e.g., because the laptop was sleeping), it fires only once on wake-up — the prompt is wrapped in a `<cron-fire>` envelope with a `coalescedCount`. Recurring tasks that have been alive for more than 7 days fire one final time with `stale="true"` and are then automatically deleted; call `Cron` with `action: "create"` again to keep them.

**`Cron` with `action: "list"`** is read-only and needs no other parameters. It returns one record per active task with fields: `id`, `cron`, `humanSchedule`, `nextFireAt`, `recurring`, `deliveryMode`, optional `trigger` and `lastTriggerCheck`, `ageDays`, and `stale`. Records are separated by `---` in insertion order.

**`Cron` with `action: "delete"`** accepts a single `id`. For recurring tasks, all future fires stop immediately and any in-flight trigger script is terminated; for one-time tasks, a fire not yet admitted is cancelled. One-time tasks that have already fired are auto-deleted, so deleting an already-fired one-time task returns `No cron job with id ...`. Deletion is irreversible — use `Cron` with `action: "create"` again to restore. This action is blocked in Plan mode.

A `create` or `delete` that reports success has already been written to disk. When the save itself fails, the tool returns the error and the stored schedule stays as it was, so a success receipt never describes a task that only exists in memory.

## Goal

The main agent's `Goal` tool uses `action: "create"`, `"get"`, or `"update"`; older `CreateGoal`, `GetGoal`, and `UpdateGoal` names still work for existing profiles and approval rules but are no longer advertised separately. `create` needs a verifiable `objective` and an optional `completionCriterion`; `replace: true` abandons an existing goal only when requested. `get` reads its state. `update` sets `active`, `complete`, or `blocked`; completion requires verifying the objective, and a nonterminal blocker must persist for three consecutive goal turns. `get` and `update` run without approval. Except in Auto mode, `create` first shows you the new goal for review, where you can also choose the permission mode it runs in; rejecting it means the goal is not created. YOLO mode passes this review without asking.

Goals have no hard budget by default. Only the user can set or clear budgets in the GUI goal editor; chat instructions do not configure them. Legacy `SetGoalBudget` and `action: "set_budget"` calls return an unavailable error without changing the budget. For user controls and examples, see [Goals](../guides/goals.md#manage-goals-in-the-web-ui).

## Next steps

- [Agent & Sub-Agents](../customization/agents-and-subagents.md) — Scheduling mechanics and context isolation for the `AgentRun` tool
- [Hooks](../customization/hooks.md) — Trigger local scripts before and after tool calls
- [Slash Commands](./slash-commands.md) — Quick reference for TUI built-in control commands
