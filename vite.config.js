import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  // Relative base so the same build works on GitHub Pages (/FlashCardApp/) and inside the Android app.
  base: './',
  plugins: [react()],
})
