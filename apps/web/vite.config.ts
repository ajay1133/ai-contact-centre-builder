import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// React Compiler performs automatic memoization, so manual useMemo/useCallback are not needed.
export default defineConfig({
  plugins: [
    react({
      compiler: true,
    }),
    tailwindcss(),
  ],
  server: {
    port: 5173,
  },
});
