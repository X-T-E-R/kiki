<script setup lang="ts">
import DefaultTheme from 'vitepress/theme'
import { useData, withBase } from 'vitepress'
import HomeE4Hero from './HomeE4Hero.vue'

const { Layout } = DefaultTheme
const { frontmatter, lang } = useData()
</script>

<template>
  <div v-if="frontmatter.layout === 'home'" class="e4-home-shell">
    <HomeE4Hero />
    <div class="e4-sr-content" aria-hidden="true">
      <Content />
    </div>
  </div>

  <div v-else-if="frontmatter.layout === false" class="e4-redirect-shell">
    <Content />
  </div>

  <Layout v-else>
    <template #doc-footer-before>
      <p>
        <a :href="withBase(`/${lang.startsWith('zh') ? 'zh' : 'en'}/release-notes/changelog.html`)">
          {{ lang.startsWith('zh') ? '发布说明' : 'Release Notes' }}
        </a>
      </p>
    </template>
  </Layout>
</template>
