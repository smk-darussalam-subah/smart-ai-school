'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

type Component = 'work' | 'practice' | 'theory';
type Evidence = { key: string; label: string; component: Component; sessionId?: string; weight?: number };
type Competency = { key: string; label: string; items: Evidence[] };
type Profile = 'TKJ' | 'TO' | 'AKL';
type Scope = { classId: string; academicYear: string; semester: number };
type Setup = {
  group: { name: string; majorCode: string };
  profile: Profile | null;
  plan: { profile: Profile; revision: number; competencies: Competency[] } | null;
  sessions: Array<{ id: string; title: string; teachingAssignment: { subject: string } | null }>;
  hasMoreSessions: boolean;
};
const labels = { work: 'Sikap Kerja', practice: 'Praktik', theory: 'Teori' };
const profiles: Record<Profile, string> = { TKJ: '20% / 50% / 30%', TO: '20% / 60% / 20%', AKL: '40% / 30% / 30%' };
const categories = ['work', 'practice', 'theory'] as const;
const selectStyle = 'min-h-11 rounded-md border bg-background px-3';
const newEvidence = (component: Component): Evidence => ({ component, key: crypto.randomUUID(), label: '' });

function useSkillSetup(scope: Scope, open: boolean) {
  const url = '/api/backend/report-semester/skill-plan?' + new URLSearchParams({
    classId: scope.classId, academicYear: scope.academicYear, semester: String(scope.semester),
  });
  const [data, setData] = useState<Setup | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setData(null);
    setError('');
    void (async () => {
      try {
        const response = await fetch(url, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        const result = await response.json() as Setup;
        if (!controller.signal.aborted) setData(result);
      } catch {
        if (!controller.signal.aborted) setError('Pemetaan Paspor belum dapat dimuat. Periksa izin dan koneksi.');
      }
    })();
    return () => controller.abort();
  }, [open, retry, url]);
  return { data, error, retry: () => setRetry(value => value + 1) };
}

export default function ReportSkillSetup({ scope }: { scope: Scope }) {
  const [open, setOpen] = useState(false);
  const result = useSkillSetup(scope, open);
  return <details className="rounded-lg border px-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer py-3 font-semibold">Pemetaan Paspor Keahlian rombel</summary>
    {open && (result.error ? <div className="space-y-2 pb-3"><p role="alert">{result.error}</p>
      <Button type="button" variant="outline" onClick={result.retry}>Coba lagi</Button></div>
      : result.data ? <SetupForm scope={scope} initial={result.data} /> : <p className="pb-3" role="status">Memuat pemetaan…</p>)}
  </details>;
}

function SetupForm({ initial, scope }: { initial: Setup; scope: Scope }) {
  const profile = initial.profile;
  const [revision, setRevision] = useState(initial.plan?.revision ?? 0);
  const [rows, setRows] = useState(initial.plan?.competencies ?? []);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const updateRow = (key: string, update: (row: Competency) => Competency) =>
    setRows(current => current.map(row => row.key === key ? update(row) : row));

  if (!profile) return <p className="pb-3 text-sm">Jurusan {initial.group.majorCode} belum memiliki profil bobot Paspor Keahlian.</p>;
  return <form className="space-y-4 pb-3" onSubmit={async e => {
    e.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const result = await fetch('/api/backend/report-semester/skill-plan', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...scope, profile, revision, competencies: rows }),
      });
      if (result.ok) {
        const saved = await result.json() as { revision: number };
        setRevision(saved.revision);
        setMessage('Pemetaan disimpan. Perbarui draf rapor untuk mengambil versi ini.');
      } else setMessage(result.status === 409 ? 'Pemetaan atau referensi jurusan berubah. Buka kembali dan periksa data.'
        : 'Pemetaan belum tersimpan. Periksa kelengkapan sumber dan jumlah bobot.');
    } catch { setMessage('Pemetaan belum tersimpan. Isian tetap tersedia.'); }
    finally { setBusy(false); }
  }}>
    <p className="text-sm text-muted-foreground">{initial.group.name} · {initial.group.majorCode}</p>
    <fieldset disabled={busy} className="space-y-3">
      <p className="text-sm">Sikap Kerja / Praktik / Teori · <strong>{profile} · {profiles[profile]}</strong></p>
      {rows.map((row, rowIndex) => <fieldset key={row.key} className="space-y-3 rounded-lg border p-3">
        <legend className="px-1 font-semibold">Kompetensi {rowIndex + 1}</legend>
        <label className="grid gap-1 text-sm">Nama kompetensi
          <Input required maxLength={140} value={row.label} onChange={e => updateRow(row.key, value => ({ ...value, label: e.target.value }))} />
        </label>
        {categories.map(component => <div key={component} className="space-y-2">
          <p className="text-sm font-semibold">{labels[component]}</p>
          {row.items.filter(item => item.component === component).map((item, index, group) => {
            const change = (values: Partial<Evidence>) => updateRow(row.key, value => ({
              ...value, items: value.items.map(entry => entry.key === item.key ? { ...entry, ...values } : entry),
            }));
            const known = !item.sessionId || initial.sessions.some(session => session.id === item.sessionId);
            return <div key={item.key} className="grid gap-2 rounded-md border p-2 sm:grid-cols-2">
              <label className="grid gap-1 text-sm">Nama bukti {index + 1}
                <Input required value={item.label} maxLength={140} onChange={e => change({ label: e.target.value })} />
              </label>
              {component !== 'work' && <label className="grid gap-1 text-sm">Sumber nilai
                <select required={component === 'theory'} value={item.sessionId ?? ''} className={selectStyle}
                  onChange={e => change({ sessionId: e.target.value || undefined })}>
                  <option value="">{component === 'theory' ? 'Pilih uji teori terkait' : 'Rubrik praktik'}</option>
                  {!known && item.sessionId && <option value={item.sessionId}>{item.label} · Uji tersimpan</option>}
                  {initial.sessions.map(s => <option key={s.id} value={s.id}>{s.title} · {s.teachingAssignment?.subject}</option>)}
                </select>
              </label>}
              <label className="grid gap-1 text-sm">Bobot internal (%)
                <Input type="number" min={1} max={100} step={1} placeholder="Rata" value={item.weight ?? ''}
                  onChange={e => change({ weight: e.target.value === '' ? undefined : Number(e.target.value) })} />
              </label>
              {group.length > 1 && <Button type="button" variant="ghost" className="min-h-11 sm:self-end"
                onClick={() => updateRow(row.key, value => ({ ...value, items: value.items.filter(entry => entry.key !== item.key) }))}>Hapus bukti {index + 1}</Button>}
            </div>;
          })}
          <Button type="button" variant="outline" className="min-h-11" disabled={row.items.length >= 40}
            onClick={() => updateRow(row.key, value => ({ ...value, items: [...value.items, newEvidence(component)] }))}>Tambah bukti {labels[component]}</Button>
        </div>)}
        <Button type="button" variant="ghost" className="min-h-11" onClick={() => setRows(current => current.filter(item => item.key !== row.key))}>Hapus kompetensi {rowIndex + 1}</Button>
      </fieldset>)}
      <Button type="button" variant="outline" className="min-h-11" disabled={rows.length >= 20} onClick={() =>
        setRows(current => [...current, { key: crypto.randomUUID(), label: '', items: categories.map(newEvidence) }])}>Tambah kompetensi</Button>
    </fieldset>
    {initial.hasMoreSessions && <p className="text-sm text-muted-foreground">Pemilih menampilkan 200 uji terbaru di rombel ini.</p>}
    {message && <p role="status" className="text-sm">{message}</p>}
    <Button type="submit" disabled={busy || !rows.length || !profile} className="min-h-11">Simpan pemetaan</Button>
  </form>;
}

export function ReportSkillObservation({ scope, studentId }: { scope: Scope; studentId: string }) {
  const [open, setOpen] = useState(false);
  const { data, error, retry } = useSkillSetup(scope, open);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const items = data?.plan?.competencies.flatMap(row => row.items.filter(item => !item.sessionId)
    .map(item => ({ ...item, competency: row.label }))) ?? [];
  return <details className="rounded-lg border px-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="min-h-11 cursor-pointer py-3 font-semibold">Catat hasil rubrik Paspor</summary>
    {open && !data && <p className="pb-3" role="status">{error || 'Memuat rubrik…'}</p>}
    {error && <Button type="button" variant="outline" onClick={retry}>Coba lagi</Button>}
    {open && data && !items.length && <p className="pb-3 text-sm">Siapkan pemetaan rombel untuk mencatat hasil rubrik.</p>}
    {open && !!items.length && <form className="space-y-3 pb-3" onSubmit={async e => {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const planRevision = data?.plan?.revision;
      if (!planRevision) return;
      setBusy(true);
      try {
        const response = await fetch('/api/backend/report-semester/skill-observation', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...scope, studentId, planRevision, evidenceKey: form.get('evidenceKey'),
            score: Number(form.get('score')), maximum: Number(form.get('maximum')), source: form.get('source') }),
        });
        setMessage(response.ok ? 'Hasil rubrik disimpan. Perbarui draf rapor.' : response.status === 409
          ? 'Pemetaan berubah. Buka kembali panel ini dan pilih rubrik terbaru.'
          : 'Hasil rubrik belum tersimpan. Periksa skala dan akses.');
      } catch { setMessage('Koneksi terputus. Isian tetap tersedia.'); }
      finally { setBusy(false); }
    }}>
      <label className="grid gap-1 text-sm">Bukti rubrik<select name="evidenceKey" required className={selectStyle} defaultValue="">
        <option value="">Pilih bukti</option>
        {items.map(item => <option key={item.key} value={item.key}>{item.competency} · {item.label}</option>)}
      </select></label>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid gap-1 text-sm">Skor diperoleh<Input required name="score" type="number" min={0} max={1000000} step="0.001" /></label>
        <label className="grid gap-1 text-sm">Skor maksimal<Input required name="maximum" type="number" min="0.001" max={1000000} step="0.001" /></label>
      </div>
      <label className="grid gap-1 text-sm">Rujukan rubrik<Input required name="source" maxLength={200} /></label>
      {message && <p role="status" className="text-sm">{message}</p>}
      <Button type="submit" disabled={busy} className="min-h-11">Simpan hasil rubrik</Button>
    </form>}
  </details>;
}
