/**
 * First-run starter reachability (story 56, mobile/API lens P2-12): the
 * welcome flow listed all three starters as 'ready' — a CATALOG fact
 * (the list is installed) read as a SITE fact — while only one of them
 * answered from the lens's host. The Settings registry already labels a
 * failed site correctly (unreachable / blocked by an anti-bot
 * challenge) once it has been checked; the starters had simply never
 * been checked.
 *
 * So the sites step checks each starter whose last check is 'unknown'
 * ONCE, through the same single-site check the Settings row's Check
 * button runs (POST /api/modules/{id}/check — the server's ONE
 * classification). This is not batch or scheduled probing: at most
 * three requests, one per curated starter, and only while the user is
 * on the step that asks them to choose sites. A check that fails to run
 * leaves the record as it was ('not checked'), never 'ready'.
 */
import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { ModuleAvailabilityT, ModuleSummaryT } from '../../api/hooks';
import { unwrap } from '../../api/hooks';
import { useApiClient } from '../../api/context';

export type StarterReadiness = 'checking' | 'ready' | 'blocked' | 'unreachable' | 'not-checked' | 'needs-catalog';

/** One starter's first-run state, from its catalog + last check. */
export function starterReadiness(module: ModuleSummaryT, checking: boolean): StarterReadiness {
  const status: ModuleAvailabilityT['status'] = module.availability.status;
  if (status === 'blocked') {
    return 'blocked';
  }
  if (status === 'unreachable') {
    return 'unreachable';
  }
  if (checking) {
    return 'checking';
  }
  if (!module.catalogInstalled) {
    return 'needs-catalog';
  }
  return status === 'reachable' ? 'ready' : 'not-checked';
}

export const STARTER_READINESS_LABEL: Readonly<Record<StarterReadiness, string>> = {
  checking: 'checking…',
  ready: 'ready',
  blocked: 'blocked by anti-bot',
  unreachable: 'unreachable',
  'not-checked': 'not checked',
  'needs-catalog': 'needs setup',
};

/** Check every never-checked starter once; returns the ids in flight. */
export function useStarterCheck(starters: readonly ModuleSummaryT[]): ReadonlySet<string> {
  const client = useApiClient();
  const queryClient = useQueryClient();
  const started = useRef<Set<string>>(new Set());
  const [checking, setChecking] = useState<ReadonlySet<string>>(new Set());

  useEffect((): void => {
    const due = starters.filter(
      (module): boolean => module.availability.status === 'unknown' && !started.current.has(module.id),
    );
    if (due.length === 0) {
      return;
    }
    for (const module of due) {
      started.current.add(module.id);
    }
    setChecking((prev): ReadonlySet<string> => new Set([...prev, ...due.map((m): string => m.id)]));
    for (const module of due) {
      void unwrap(client.POST('/api/modules/{id}/check', { params: { path: { id: module.id } } }))
        .catch((): undefined => undefined)
        .finally((): void => {
          setChecking((prev): ReadonlySet<string> => {
            const next = new Set(prev);
            next.delete(module.id);
            return next;
          });
          // The availability record rides /api/modules.
          void queryClient.invalidateQueries({ queryKey: ['modules'] });
        });
    }
  }, [starters, client, queryClient]);

  return checking;
}
