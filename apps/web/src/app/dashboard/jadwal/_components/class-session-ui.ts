export type ClassSessionAction = 'start' | 'complete';

export function classSessionAction(status: string): ClassSessionAction | null {
  if (status === 'SCHEDULED' || status === 'REASSIGNED') return 'start';
  if (status === 'STARTED') return 'complete';
  return null;
}

export function claimClassSessionAction(inFlight: Set<string>, key: string): boolean {
  if (inFlight.has(key)) return false;
  inFlight.add(key);
  return true;
}

// Follow an explicit fragment once, after the timetable has settled. The native
// fragment scroll can run before the asynchronously loaded matrix has a height.
export function bindTodayClassSessionLink(
  browser: Window,
  details: HTMLDetailsElement,
  ready: boolean,
  handled: { current: boolean },
): () => void {
  const hash = '#today-class-sessions';
  let frame: number | null = null;

  const cancelFrame = () => {
    if (frame !== null) browser.cancelAnimationFrame(frame);
    frame = null;
  };

  const follow = () => {
    if (browser.location.hash !== hash) {
      handled.current = false;
      cancelFrame();
      return;
    }
    if (!ready || handled.current || frame !== null) return;

    frame = browser.requestAnimationFrame(() => {
      frame = null;
      if (browser.location.hash !== hash || handled.current || !details.isConnected) return;
      const panel = details.querySelector<HTMLElement>('#today-class-sessions');
      if (!panel) return;
      details.open = true;
      panel.scrollIntoView({ block: 'start', behavior: 'instant' });
      handled.current = true;
    });
  };

  browser.addEventListener('hashchange', follow);
  follow();
  return () => {
    browser.removeEventListener('hashchange', follow);
    cancelFrame();
  };
}
