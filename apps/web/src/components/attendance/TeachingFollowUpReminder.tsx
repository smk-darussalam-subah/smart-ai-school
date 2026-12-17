'use client';

import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import Link from 'next/link';
import { z } from 'zod';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { followUpReminderMinutes, followUpSchema, type TeachingFollowUp } from '@/lib/teaching-follow-up';
import { useAttendance } from './AttendanceEngine';

const feedSchema = z.object({
  day: z.string().date(),
  items: z.array(followUpSchema),
  generatedAt: z.string().datetime(),
});
const pollInterval = 2 * 60_000;
const minimumGap = 60_000;

export default function TeachingFollowUpReminder({ viewer }: { viewer: string }) {
  const path = usePathname();
  const safePage = path === '/dashboard' || path === '/dashboard/tindak-lanjut';
  const { busy } = useAttendance();
  const [active, setActive] = useState<TeachingFollowUp | null>(null);
  const current = useRef<TeachingFollowUp | null>(null);
  const openedKey = useRef<string | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const prefix = `diis:teaching-reminder:${viewer}`;

  useEffect(() => {
    let disposed = false;
    let request: AbortController | undefined;
    let previousDay = '';

    function close() {
      current.current = null;
      openedKey.current = null;
      setActive(null);
    }

    function available() {
      return !disposed && !document.hidden && !busy && safePage;
    }

    async function check() {
      if (!available() || request) return;
      const controller = new AbortController();
      request = controller;
      try {
        const response = await fetch('/api/teacher-follow-up', { cache: 'no-store', signal: controller.signal });
        const feed = feedSchema.safeParse(response.ok ? await response.json() : null);
        if (!available()) return;
        if (!feed.success) {
          close();
          return;
        }
        const items = feed.data.items.filter(item => item.reminder !== null);
        if (previousDay !== feed.data.day) {
          previousDay = feed.data.day;
          // Store only reminder keys and timestamps. Expired days are removed for this account.
          try {
            for (const key of Object.keys(localStorage)) {
              if (key.startsWith(`${prefix}:`) && !key.startsWith(`${prefix}:${previousDay}:`))
                localStorage.removeItem(key);
            }
          } catch { /* Storage is optional. */ }
        }
        if (current.current) {
          if (items.some(item => item.id === current.current?.id && item.reminder === current.current.reminder)) return;
          close();
          return;
        }
        const present = () => {
          if (!available() || document.querySelector('[role="dialog"], dialog[open]') ||
            document.activeElement?.closest('form')) return;
          const now = Date.now();
          const keyRoot = `${prefix}:${feed.data.day}`;
          let next: TeachingFollowUp | undefined;
          try {
            if (Number(localStorage.getItem(`${keyRoot}:last`)) + minimumGap > now) return;
            next = [...items].sort((left, right) => priority(left) - priority(right)).find(item =>
              Number(localStorage.getItem(`${keyRoot}:${item.id}:${item.reminder}`)) <= now);
            if (!next) return;
            localStorage.setItem(`${keyRoot}:last`, String(now));
            const itemKey = `${keyRoot}:${next.id}:${next.reminder}`;
            localStorage.setItem(itemKey, String(now + followUpReminderMinutes * 60_000));
            openedKey.current = itemKey;
          } catch { return; }
          current.current = next;
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          setActive(next);
        };
        if (navigator.locks) await navigator.locks.request(prefix, { ifAvailable: true }, lock => {
          if (lock) present();
        });
        else present();
      } catch {
        if (!disposed) close();
      } finally {
        if (request === controller) request = undefined;
      }
    }

    if (!safePage || busy) {
      close();
      return;
    }
    const first = window.setTimeout(() => { void check(); }, 3_000);
    const timer = window.setInterval(() => { void check(); }, pollInterval);
    const visibility = () => { if (!document.hidden) void check(); else close(); };
    document.addEventListener('visibilitychange', visibility);
    return () => {
      disposed = true;
      request?.abort();
      window.clearTimeout(first);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [busy, safePage, prefix]);

  function dismiss() {
    if (openedKey.current) {
      try { localStorage.setItem(openedKey.current, String(Date.now() + followUpReminderMinutes * 60_000)); }
      catch { /* Storage is optional. */ }
    }
    openedKey.current = null;
    current.current = null;
    setActive(null);
  }

  return <Dialog open={active !== null} onOpenChange={(open: boolean) => { if (!open) dismiss(); }}>
    {active && <DialogContent className="w-[calc(100%-2rem)] max-w-md" onCloseAutoFocus={(event: Event) => {
      if (opener.current?.isConnected && opener.current !== document.body) {
        event.preventDefault();
        opener.current.focus();
      }
    }}>
      <DialogHeader>
        <p className="text-sm font-semibold text-orange-800 dark:text-orange-300">Pengingat harian</p>
        <DialogTitle>{active.title}</DialogTitle>
        <DialogDescription>{active.detail}. {active.reminder === 'start'
          ? 'Periksa rincian dan mulai sesi jika sudah siap.'
          : 'Periksa daftar siswa dan isi atau koreksi presensi per JP.'}</DialogDescription>
      </DialogHeader>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="outline" className="min-h-11" onClick={dismiss}>Ingatkan nanti</Button>
        <Button asChild className="min-h-11"><Link href={active.href} onClick={dismiss}>{active.action}</Link></Button>
      </div>
    </DialogContent>}
  </Dialog>;
}

function priority(item: TeachingFollowUp) {
  return item.reminder === 'start' ? 0 : item.reminder === 'before-end' ? 1 : 2;
}
