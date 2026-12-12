Request a strict summary-free context window renewal at the end of this step.

Pass an empty object `{}`. This tool must be the only tool call in your response; do not combine it with `TodoList` or any other tool call.

Renewal is only available to the root native main agent when context usage is at least 70% of `auto_compact_tokens`, working notes include non-empty `goal` and `next`, and the current window handoff plus all human input in view have been reviewed via `TodoList` with `review_handoff: true`.

When prechecks pass, this tool returns `{"status":"requested",...}` and defers actual renewal until the step settles. At the step boundary, the engine verifies strict relay eligibility and minimum net token release without calling a summarization model. If renewal is rejected at the step boundary, the current context window remains unchanged and a system reminder explains why.
