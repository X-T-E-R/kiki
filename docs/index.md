---
layout: false
title: Kiki — One session. Every model on its best job.
titleTemplate: false
description: Open-source multi-model agent app and CLI on your machine (the desktop installer includes the CLI and local daemon). Delegate across Claude, Codex, Gemini, or local models—drive browsers, desktops, 60fps Android phones, and Office docs, and keep jobs moving in the background.
head:
  - - script
    - {}
    - "(function(){try{var l=(navigator.language||navigator.userLanguage||'').toLowerCase();var d=l.indexOf('en')===0?'en/':'zh/';var p='/'+location.pathname.replace(/^\\/+/, '').replace(/\\/{2,}/g,'/');if(/\\/index\\.html$/i.test(p)){p=p.replace(/index\\.html$/i,'');}else if(!p.endsWith('/')){p+='/';}var u=new URL(p+d,location.origin);if(u.origin===location.origin){u.search=location.search;u.hash=location.hash;location.replace(u.href);}}catch(e){}})();"
  - - noscript
    - {}
    - '<meta http-equiv="refresh" content="0; url=./zh/">'
---

<script setup>
import { onMounted } from 'vue'
import { useRouter, withBase } from 'vitepress'

const router = useRouter()

onMounted(() => {
  const lang = (navigator.language || navigator.userLanguage || '').toLowerCase()
  const target = lang.startsWith('en') ? '/en/' : '/zh/'
  const dest = new URL(withBase(target), window.location.origin)
  if (dest.origin === window.location.origin) {
    dest.search = window.location.search
    dest.hash = window.location.hash
    router.go(`${dest.pathname}${dest.search}${dest.hash}`)
  }
})
</script>
