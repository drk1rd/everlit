import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { ApiError } from './lib/api';
import { LiveContext } from './lib/context';
import { LiveClient } from './lib/live';
import { router } from './router';
import './index.css';

const qc = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 5_000,
      retry: (n, e) => !(e instanceof ApiError && (e.status === 401 || e.status === 404)) && n < 2,
    },
  },
});

// A 401 anywhere means the sign-in ended (expired, revoked, signed out elsewhere).
qc.getQueryCache().subscribe((ev) => {
  const err = ev.query.state.error;
  if (err instanceof ApiError && err.status === 401 && ev.query.queryKey[0] !== 'auth') {
    void qc.invalidateQueries({ queryKey: ['auth'] });
  }
});

const live = new LiveClient(qc);
// Connect once signed in; reconnecting before that would only get 401s.
void fetch('/v1/auth/status', { credentials: 'same-origin' })
  .then((r) => r.json() as Promise<{ signed_in: boolean }>)
  .then((s) => s.signed_in && live.start());
router.subscribe('onResolved', () => {
  if (live.status === 'closed' || live.status === 'connecting') {
    void fetch('/v1/auth/status')
      .then((r) => r.json() as Promise<{ signed_in: boolean }>)
      .then((s) => s.signed_in && live.status !== 'open' && live.start());
  }
});

if ('serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').catch(() => undefined);
}

const el = document.getElementById('root');
if (!el) throw new Error('missing #root');
createRoot(el).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <LiveContext.Provider value={live}>
        <RouterProvider router={router} />
      </LiveContext.Provider>
    </QueryClientProvider>
  </StrictMode>,
);
