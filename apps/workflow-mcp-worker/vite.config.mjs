import {defineConfig} from 'vite';
import tailwindcss from '@tailwindcss/vite';
export default defineConfig({
  root:'frontend',
  plugins:[tailwindcss()],
  esbuild:{jsx:'automatic'},
  build:{outDir:'../.build/portal',emptyOutDir:true,assetsInlineLimit:0},
});
