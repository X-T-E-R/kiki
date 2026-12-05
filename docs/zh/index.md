---
layout: home
title: Kiki — 自带模型，跑你自己的 Agent 引擎
titleTemplate: false
description: Kiki 是跑在你电脑上的开源 Agent 运行时。接上已有的 API 密钥、Codex / Copilot 订阅或本地模型，在同一会话里把实现和只读审查交给不同模型，也能直接操作桌面与真机。
hero:
  name: Kiki
  text: 自带模型，跑你自己的 Agent 引擎
  tagline: Kiki 是跑在你电脑上的开源 Agent 运行时。接上已有的 API 密钥、Codex / Copilot 订阅或本地模型，在同一会话里把实现和只读审查交给不同模型，也能直接操作桌面与真机。
  actions:
    - theme: brand
      text: 快速上手
      link: ./getting-started/installation
    - theme: alt
      text: 看看它能做什么
      link: ./features/index
    - theme: alt
      text: 发布说明
      link: ./release-notes/changelog
features:
  - title: "让不同模型分头写，再互相挑刺"
    details: "把任务交给主会话，它会按角色调起不同模型在隔离工作树里实现，再派只读 reviewer 对着真实 diff 挑刺；审查意见直接回到原会话，不用你在两个窗口之间来回复制粘贴。"
    link: ./features/workbench
  - title: "改完代码，直接去真机和桌面上验"
    details: "接入 MIT 官方插件，Agent 就能以 60fps 点按实体 Android 手机、操控多屏桌面与登录态浏览器，把真实测试画面带回原会话；你一碰键鼠，控制权立刻归还。"
    link: ./features/browser-and-computer
  - title: "每条规则都是明文。随时查清，一键分享。"
    details: "角色 Markdown、技能与可撤销记忆全存在本机 ~/.kiki。跑一句 kiki prompt-fields explain 就能查清本地 6 层指令谁最终生效；调好的提示词与模型参数可打包成 Recipe 发给队友，不带走密钥与聊天记录。"
    link: ./customization/recipes
  - title: "3GB+ 秒开与保前缀压缩"
    details: "后台索引线程不到 1 秒恢复 3GB+ 大会话，250k+ 长跑保持 99%+ 提示词缓存命中，配合 /goal 目标推进、消息队列与定时巡检持续运转。"
    link: ./features/long-work
  - title: "一处守护，全端互通"
    details: "Electron 44 桌面端、终端 TUI、Web、VS Code、Zed ACP 与 Android（局域网或自托管端到端加密 kiki-relay）共享同一份本地会话与存储。"
    link: ./features/spaces
---
