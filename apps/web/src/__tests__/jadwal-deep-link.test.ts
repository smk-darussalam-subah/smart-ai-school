import { bindTodayClassSessionLink } from '../app/dashboard/jadwal/_components/class-session-ui';

function fixture(initialHash = '#today-class-sessions') {
  const location = { hash: initialHash };
  const listeners = new Set<() => void>();
  const frames = new Map<number, FrameRequestCallback>();
  let sequence = 0;
  const browser = {
    location,
    addEventListener: (_event: string, handler: () => void) => listeners.add(handler),
    removeEventListener: (_event: string, handler: () => void) => listeners.delete(handler),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      frames.set(++sequence, callback);
      return sequence;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  } as unknown as Window;
  const panel = { scrollIntoView: jest.fn() };
  const details = { open: false, isConnected: true, querySelector: jest.fn(() => panel) };
  const handled = { current: false };
  const bind = (ready: boolean) => bindTodayClassSessionLink(
    browser, details as unknown as HTMLDetailsElement, ready, handled,
  );
  return {
    panel, details, handled, bind, listeners, frames,
    hash: (hash: string) => {
      location.hash = hash;
      listeners.forEach(handler => handler());
    },
    tick: () => {
      const scheduled = [...frames.values()];
      frames.clear();
      scheduled.forEach(callback => callback(0));
    },
  };
}

describe('Jadwal fragment navigation', () => {
  it('opens and scrolls only after the timetable settles', () => {
    const f = fixture();
    const clear = f.bind(false);
    f.tick();
    expect(f.details.open).toBe(false);
    expect(f.panel.scrollIntoView).not.toHaveBeenCalled();
    clear();
    const finish = f.bind(true);
    expect(f.panel.scrollIntoView).not.toHaveBeenCalled();
    f.tick();
    expect(f.details.open).toBe(true);
    expect(f.panel.scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'instant' });
    expect(f.handled.current).toBe(true);
    finish();
  });

  it('keeps normal entry and an unrelated hash unchanged', () => {
    const f = fixture('#main-content');
    const clear = f.bind(true);
    f.tick();
    expect(f.details.open).toBe(false);
    expect(f.panel.scrollIntoView).not.toHaveBeenCalled();
    clear();
  });

  it('does not reclaim scroll after reload or duplicate hash notification', () => {
    const f = fixture();
    const first = f.bind(true);
    f.tick();
    f.details.open = false;
    f.hash('#today-class-sessions');
    f.tick();
    first();
    const duringReload = f.bind(false);
    duringReload();
    const afterReload = f.bind(true);
    f.tick();
    expect(f.details.open).toBe(false);
    expect(f.panel.scrollIntoView).toHaveBeenCalledTimes(1);
    afterReload();
  });

  it('allows a new explicit hash after navigating away', () => {
    const f = fixture();
    const clear = f.bind(true);
    f.tick();
    f.hash('#main-content');
    f.hash('#today-class-sessions');
    f.tick();
    expect(f.panel.scrollIntoView).toHaveBeenCalledTimes(2);
    clear();
  });

  it('cancels a pending scroll on navigation away or unmount', () => {
    const f = fixture();
    const clear = f.bind(true);
    f.hash('#main-content');
    f.tick();
    expect(f.panel.scrollIntoView).not.toHaveBeenCalled();
    f.hash('#today-class-sessions');
    clear();
    f.tick();
    expect(f.panel.scrollIntoView).not.toHaveBeenCalled();
    expect(f.listeners.size).toBe(0);
  });

  it('does not change a detached disclosure', () => {
    const f = fixture();
    const clear = f.bind(true);
    f.details.isConnected = false;
    f.tick();
    expect(f.panel.scrollIntoView).not.toHaveBeenCalled();
    clear();
    expect(f.handled.current).toBe(false);
  });
});
