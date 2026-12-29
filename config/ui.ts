import { resolve } from 'node:path'
import type { StxOptions } from '@stacksjs/stx'

const projectRoot = resolve(import.meta.dir, '..')

const uiConfig: StxOptions = {
  root: projectRoot,
  pagesDir: resolve(projectRoot, 'resources', 'views'),
  componentsDir: resolve(projectRoot, 'resources', 'components'),
  partialsDir: resolve(projectRoot, 'resources', 'components'),
  defaultTitle: 'Birdseye - Realtime AI Agent Wallboard',
  ssr: true,
  cache: false,
  strict: true,
  skipDefaultSeoTags: true,
  css: {
    config: resolve(projectRoot, 'config', 'css.ts'),
    content: [resolve(projectRoot, 'resources', '**', '*.{stx,html}')],
    preflight: true,
    minify: false,
  },
}

export default uiConfig
