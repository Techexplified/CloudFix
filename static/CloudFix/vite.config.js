import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    strictPort: true, // fail loudly instead of silently moving to 3001 (the tunnel only proxies 3000)
    host: true        // listen on both IPv4 (127.0.0.1) and IPv6 (::1)
  },
  build: {
    outDir: 'build'
  },
  base: './'
});
