---
layout: home
title: Kiki — Bring your models. Own the harness.
titleTemplate: false
description: Open-source local agent runtime. Plug in Claude, Codex, Gemini, Kimi, or local models—assign implementation and read-only review to different models in one session, and test on real screens.
---

<script setup>
import { onMounted } from 'vue'
import { useRouter, withBase } from 'vitepress'

const router = useRouter()

onMounted(() => {
  const lang = navigator.language || navigator.userLanguage
  if (lang.startsWith('en')) {
    router.go(withBase('/en/'))
  } else {
    router.go(withBase('/zh/'))
  }
})
</script>
