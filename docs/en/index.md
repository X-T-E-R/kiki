---
layout: home
title: Kiki — Bring your models. Own the harness.
titleTemplate: false
description: Kiki is an open-source agent runtime on your machine. Plug in Claude, Codex, Gemini, or local models—assign implementation and read-only review to different models in one session, and test on real screens.
hero:
  name: Kiki
  text: Bring your models. Own the harness.
  tagline: Kiki is an open-source agent runtime on your machine. Plug in Claude, Codex, Gemini, or local models—assign implementation and read-only review to different models in one session, and test on real screens.
  actions:
    - theme: brand
      text: Get Started
      link: ./getting-started/installation
    - theme: alt
      text: See what it does
      link: ./features/index
    - theme: alt
      text: Release Notes
      link: ./release-notes/changelog
features:
  - title: "Your agents split the work. And review each other."
    details: "Hand a task to your lead session: it dispatches implementation across models in isolated worktrees, then sends a read-only reviewer to check the real diff—returning findings straight back with zero copy-paste."
    link: ./features/workbench
  - title: "Test the fix where the bug actually lives."
    details: "With MIT plugins, your agents tap physical Android phones at 60fps, drive multi-DPI desktops and logged-in browsers, and bring the real screen back to the session—touch your mouse or keyboard and Kiki yields immediately."
    link: ./features/browser-and-computer
  - title: "Every rule is a plain file. Trace it or share a Recipe."
    details: "Roles, skills, and undoable memory stay as readable files in ~/.kiki. Run kiki prompt-fields explain to see which of the 6 local layers won, or pack tuned prompts and model settings into a clean Recipe without exposing keys or chat logs."
    link: ./customization/recipes
  - title: "3GB+ sub-second open & prefix-safe compaction"
    details: "Worker index opens 3GB+ histories in <1s while holding 99%+ prompt cache hits across 250k+ long-horizon runs, paired with /goal loops, message queues, and cron prompts."
    link: ./features/long-work
  - title: "One daemon, every client"
    details: "Electron 44 desktop, terminal TUI, browser Web UI, VS Code, Zed ACP, and Android over LAN or self-hosted E2EE kiki-relay share one local Kiki home."
    link: ./features/spaces
---
