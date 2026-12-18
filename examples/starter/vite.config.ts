import {pastoria} from '@pastoria/vite';
import {defineConfig} from 'vite-plus';

export default defineConfig({
  plugins: [
    pastoria({
      target: process.env.PASTORIA_TARGET === 'worker' ? 'worker' : 'node',
    }),
  ],
  run: {
    tasks: {
      'generate:schema': {
        command: 'grats',
        cache: {input: ['lib/schema/**']},
      },
      'generate:relay': {
        command: 'relay-compiler',
        dependsOn: ['generate:schema'],
        cache: {input: ['__generated__/schema/**', 'lib/**', 'pastoria/**']},
      },
      generate: {
        command: 'pastoria',
        cache: {input: ['pastoria/**']},
        dependsOn: ['generate:relay'],
      },
    },
  },
  fmt: {
    ignorePatterns: ['__generated__/**'],
    sortTailwindcss: {},
    proseWrap: 'always',
    bracketSpacing: false,
    singleQuote: true,
  },
  lint: {
    ignorePatterns: ['__generated__/**'],
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
