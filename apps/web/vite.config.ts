import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { conditions: ['source'] },
  server: {
    proxy: {
      '/v1': { target: 'http://127.0.0.1:7420', ws: true },
    },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
