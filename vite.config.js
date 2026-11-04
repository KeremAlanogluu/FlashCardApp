import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  // Relative base so the same build works on GitHub Pages (/FlashCardApp/) and inside the Android app.
  base: './',
  // Transpile modern syntax so the app also starts on older Android WebViews / browsers.
  build: {
    target: ['es2020', 'chrome87', 'safari14'],
  },
  plugins: [react()],
})
