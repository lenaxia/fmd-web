/**
 * The SPA's one QueryClient (main.tsx mounts it): conservative retries
 * for transport failures only — a typed envelope such as 502
 * `upstream_error` surfaces at once ({@link shouldRetryQuery}).
 * Factored out of main.tsx so the wiring itself is testable.
 */
import { QueryClient } from '@tanstack/react-query';
import { shouldRetryQuery } from './errors';

export function createAppQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: shouldRetryQuery,
        refetchOnWindowFocus: false,
        staleTime: 15_000,
      },
    },
  });
}
