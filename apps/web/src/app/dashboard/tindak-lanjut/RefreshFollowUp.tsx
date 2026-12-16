'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export default function RefreshFollowUp() {
  const router = useRouter();
  useEffect(() => {
    let last = Date.now();
    function refresh() {
      if (document.hidden || Date.now() - last < 10_000) return;
      last = Date.now();
      router.refresh();
    }
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [router]);
  return null;
}
