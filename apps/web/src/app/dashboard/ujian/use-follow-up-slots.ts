'use client';

import { useEffect, useState } from 'react';

export type FollowUpSlot = {
  id: string; room: string; opensAt: string; closesAt: string; capacity: number;
  agenda: { title: string }; supervisor: string; proctorGrades: number[];
};
type Page = { rows: FollowUpSlot[]; next: string | null };
type Request = { scope: string; page: string; attempt: number; reloadChanged?: boolean };
type Result = Page & { scope: string; attempt: number; error?: string; denied?: boolean };

export function useFollowUpSlots(endpoint: string, day: string, minimumMinutes?: number | null, enabled = true) {
  const query = new URLSearchParams({ day });
  if (minimumMinutes) query.set('minimumMinutes', String(minimumMinutes));
  const scope = endpoint + '/slots?' + query.toString();
  const [request, setRequest] = useState<Request>();
  const [result, setResult] = useState<Result>();
  const activeRequest = request?.scope === scope ? request : undefined;
  const page = activeRequest?.page ?? 'first';
  const attempt = activeRequest?.attempt ?? 0;
  const current = result?.scope === scope ? result : undefined;
  const loading = Boolean(day && enabled && (!current || current.attempt !== attempt));

  useEffect(() => {
    if (!day || !enabled) return;
    const controller = new AbortController();
    fetch(scope + '&page=' + encodeURIComponent(page), { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (controller.signal.aborted) return;
        if (response.redirected || [401, 403, 404].includes(response.status)) {
          setResult({ scope, attempt, denied: true, rows: [], next: null });
          return;
        }
        if (page !== 'first' && response.status === 409) {
          const details = await response.json().catch(() => null) as { code?: string } | null;
          if (controller.signal.aborted) return;
          if (details?.code === 'EXAM_SLOT_PAGE_CHANGED') {
            setResult(undefined);
            setRequest({ scope, page: 'first', attempt: attempt + 1, reloadChanged: true });
            return;
          }
        }
        if (!response.ok) throw new Error();
        const data: Page = await response.json();
        if (controller.signal.aborted) return;
        setResult(previous => {
          const existing = page !== 'first' && previous?.scope === scope ? previous.rows : [];
          return { scope, attempt, rows: [...new Map([...existing, ...data.rows].map(slot => [slot.id, slot])).values()],
            next: data.next };
        });
      }).catch(() => {
        if (controller.signal.aborted) return;
        setResult(previous => ({
          rows: page !== 'first' && previous?.scope === scope ? previous.rows : [],
          next: page === 'first' ? null : page,
          scope, attempt, error: 'Slot belum dapat dimuat.',
        }));
      });
    return () => controller.abort();
  }, [scope, day, page, attempt, enabled]);

  function load(selectedPage: string, reloadChanged = false) {
    setRequest(previous => ({ scope, page: selectedPage, attempt: (previous?.attempt ?? 0) + 1, reloadChanged }));
  }

  return {
    slots: current?.rows ?? [], loading, denied: current?.denied ?? false, error: current?.error,
    reloadChanged: Boolean(activeRequest?.reloadChanged),
    next: current?.next ?? null,
    loadMore: () => { if (current?.next && !loading) load(current.next); },
    retry: () => { if (!loading) load(page, activeRequest?.reloadChanged); },
    reset: () => { setRequest(undefined); setResult(undefined); },
  };
}
