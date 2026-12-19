import {
  clearModulAjarRecovery, isRetiredWebVersion, readModulAjarRecovery,
  RETIRED_WEB_VERSION, storeModulAjarRecovery,
} from '@/app/dashboard/akademik/_components/modul-ajar-recovery';

const scope = { viewerId: 'synthetic-teacher', academicYear: '2026/2027', semester: 1 };
const draft = {
  target: null,
  title: 'Modul sintetis',
  subject: 'Mapel sintetis',
  classId: '',
  step: 2,
  body: { cp: 'Capaian sintetis', tp: ['Tujuan sintetis'], kegiatan: [{ inti: 'Kegiatan sintetis' }] },
};

describe('pemulihan Modul Ajar lintas versi', () => {
  let entries: Map<string, string>;

  beforeEach(() => {
    entries = new Map();
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { sessionStorage: {
        getItem: (key: string) => entries.get(key) ?? null,
        setItem: (key: string, value: string) => { entries.set(key, value); },
        removeItem: (key: string) => { entries.delete(key); },
      } },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'window');
    jest.restoreAllMocks();
  });

  it('restores the exact form and keeps it across reloads until acknowledged', () => {
    expect(storeModulAjarRecovery(scope, draft)).toBe(true);
    expect(readModulAjarRecovery(scope)).toMatchObject(draft);
    expect(readModulAjarRecovery(scope)?.body).toEqual(draft.body);
    clearModulAjarRecovery();
    expect(readModulAjarRecovery(scope)).toBeNull();
  });

  it('keeps the create request identifier across recovery reads while accepting older snapshots', () => {
    const requestId = 'ba6eed99-e3f6-4dd0-8cdc-5f9130e84ef0';
    expect(storeModulAjarRecovery(scope, { ...draft, requestId })).toBe(true);
    expect(readModulAjarRecovery(scope)?.requestId).toBe(requestId);
    expect(storeModulAjarRecovery(scope, draft)).toBe(true);
    expect(readModulAjarRecovery(scope)?.requestId).toBeUndefined();
  });

  it('does not recover into a different semester or under a different account', () => {
    expect(storeModulAjarRecovery(scope, draft)).toBe(true);
    expect(readModulAjarRecovery({ ...scope, semester: 2 })).toBeNull();
    expect(readModulAjarRecovery(scope)).toMatchObject(draft);
    expect(readModulAjarRecovery({ ...scope, viewerId: 'another-teacher' })).toBeNull();
    expect(entries.size).toBe(0);
  });

  it('drops expired or corrupt snapshots', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    expect(storeModulAjarRecovery(scope, draft)).toBe(true);
    now.mockReturnValue(1000 + 31 * 60 * 1000);
    expect(readModulAjarRecovery(scope)).toBeNull();
    expect(storeModulAjarRecovery(scope, draft)).toBe(true);
    const [key] = entries.keys();
    if (!key) throw new Error('Expected a saved recovery snapshot');
    entries.set(key, '{"version":1,"body":{"tp":42}}');
    expect(readModulAjarRecovery(scope)).toBeNull();
  });

  it('declines transfer when writing to the tab is blocked', () => {
    jest.spyOn(window.sessionStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    expect(storeModulAjarRecovery(scope, draft)).toBe(false);
  });

  it('recognizes only the exact retirement transport marker', () => {
    expect(isRetiredWebVersion(new Error(RETIRED_WEB_VERSION))).toBe(true);
    expect(isRetiredWebVersion(new Error('409: konflik data'))).toBe(false);
    expect(isRetiredWebVersion(new Error('Akses ditolak'))).toBe(false);
    expect(isRetiredWebVersion(new Error('An unexpected response was received from the server.'))).toBe(false);
  });
});
