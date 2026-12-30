import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { ApiClientProvider } from './api/context';
import { createAppQueryClient } from './api/query-client';
import { ThemeProvider } from './state/theme';
import { applyPreviewManifestToken } from './state/preview-manifest';
import { installGlobalShortcuts } from './state/global-shortcuts';
import { APP_MOUNT_ID } from './index';
import './styles/tokens.css';

/**
 * Entry point (§11 web/): one QueryClient for the whole SPA —
 * conservative retries (2, transport failures only: a typed envelope
 * such as 502 upstream_error surfaces at once, see shouldRetryQuery).
 * The ApiClientProvider mounts here too (App renders inside it).
 */
// Preview-tunnel manifest token (covers live-defect sibling): when the
// page URL carries the preview proxy's ?t credential, the manifest
// link must ride it too or its fetch 401s through the tunnel. No `t`
// param (every production deployment) — a pure no-op.
applyPreviewManifestToken(document, window.location.search);
// The '/' and Cmd/Ctrl+K layer listens from module init — before the
// first React commit — so a key pressed as soon as the page is
// interactive is never dropped (tsk-mild-rift-hauls).
installGlobalShortcuts(window);
const queryClient = createAppQueryClient();

const mount = document.getElementById(APP_MOUNT_ID);
if (mount === null) {
  throw new Error(`SPA mount #${APP_MOUNT_ID} missing from index.html`);
}

createRoot(mount).render(
  <StrictMode>
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <ApiClientProvider>
          <App />
        </ApiClientProvider>
      </QueryClientProvider>
    </ThemeProvider>
  </StrictMode>,
);
