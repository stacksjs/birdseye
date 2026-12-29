import type { CssOptions } from '@stacksjs/ts-css/engine'

const cssConfig: CssOptions = {
  content: ['./resources/**/*.{stx,html}'],
  includePreflight: true,
  darkMode: 'class',
  minify: false,
  safelist: [
    'i-hugeicons-source-code',
    'i-hugeicons-command-line',
    'i-hugeicons-help-circle',
    'i-hugeicons-checkmark-circle-02',
    'i-hugeicons-tick-02',
    'i-hugeicons-arrow-right-01',
    'i-hugeicons-alert-circle',
    'i-hugeicons-minus-sign-circle',
    'i-hugeicons-eye',
    'i-hugeicons-hard-drive',
    'i-hugeicons-clock-01',
    'i-hugeicons-git-commit',
    'i-hugeicons-git-branch',
    'i-hugeicons-sparkles',
    'i-hugeicons-copy-01',
    'i-hugeicons-sidebar-right-01',
    'i-hugeicons-cancel-01',
    'i-hugeicons-shield-01',
    'i-hugeicons-radio-01',
    'i-hugeicons-check-list',
    'i-hugeicons-folder-01',
    'i-hugeicons-activity-01',
    'i-hugeicons-layers-01',
  ],
}

export default cssConfig
