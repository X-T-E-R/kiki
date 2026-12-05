import type { Theme } from 'vitepress'
import DefaultTheme from 'vitepress/theme'
import HomeLayout from './components/HomeLayout.vue'

import './styles/fonts.css'
import './styles/vars.css'
import './styles/base.css'
import './styles/home-e4.css'

export default {
  extends: DefaultTheme,
  Layout: HomeLayout,
} satisfies Theme
