Read the current time or wait for a bounded interval without occupying a Bash process.

- `action: "now"`: returns `{ utc, timezone, local_time }`. Pass no other fields.
- `action: "sleep", seconds: 1..3600`: waits up to one hour (positive integer seconds) and returns `{ status, reason, requested_ms, elapsed_ms, current_time }`. Use `action: "now"` instead of `seconds: 0`, and use `Cron` for schedules or delays longer than 3600 seconds.

`sleep` wakes early on user steer, ready queued user input, background task notifications, execution pause, or cancellation. It must be the only tool call in your response.

Outside active goal mode, do not use `Clock` `sleep`, `Bash sleep`, `AgentList`, or `TaskOutput` to hold a turn open while automatically notifying background subagents or finite background tasks are running; continue other independent work or end your turn normally to wait for their automatic completion notification.
