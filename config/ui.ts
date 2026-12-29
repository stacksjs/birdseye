import { resolve } from 'node:path'
import type { StxOptions } from '@stacksjs/stx'
import cssConfig from './css'

const projectRoot = resolve(import.meta.dir, '..')

const uiConfig: StxOptions = {
  root: projectRoot,
  pagesDir: resolve(projectRoot, 'resources', 'views'),
  componentsDir: resolve(projectRoot, 'resources', 'components'),
  partialsDir: resolve(projectRoot, 'resources', 'components'),
  layoutsDir: resolve(projectRoot, 'resources', 'views'),
  defaultTitle: 'Birdseye - Realtime AI Agent Wallboard',
  ssr: true,
  cache: false,
  componentRenderCacheBytes: 0,
  strict: true,
  skipDefaultSeoTags: true,
  router: {
    enabled: false,
  },
  css: {
    config: resolve(projectRoot, 'config', 'css.ts'),
    content: [resolve(projectRoot, 'resources', '**', '*.{stx,html}')],
    preflight: true,
    minify: false,
    safelist: cssConfig.safelist,
  },
}

export default uiConfig
