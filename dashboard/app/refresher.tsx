'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

// Re-renders the page on the server every few seconds: router.refresh()
// fetches a fresh Server Component payload without a full reload, keeping
// scroll position (Next.js 16 docs, api-reference/functions/use-router).
// Paused while the tab is hidden, so a forgotten tab doesn't keep querying
// the API and Prometheus all night.
export function Refresher({ everyMs }: { everyMs: number }) {
  const router = useRouter();
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState === 'visible') router.refresh();
    };
    const id = setInterval(tick, everyMs);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [router, everyMs]);
  return null;
}
