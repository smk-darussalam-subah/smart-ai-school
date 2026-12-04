'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { decideStudentIdentities, previewStudentIdentities, readIdentityRoster, saveStudentIdentities } from '../actions';
import { readPastedNisn, studentIdentityChange, type IdentityChange, type IdentityPreview, type IdentityRoster } from './identity-input';

export type IdentityClass = { id: string; name: string; academicYear: string };
type Failure = { status: number; error: string };
const selectStyle = 'min-h-11 w-full rounded-md border border-input bg-background px-3 text-foreground';

export default function StudentIdentityEditor({ classes, initialClass, initialStudent }: {
  classes: IdentityClass[]; initialClass?: string; initialStudent?: string;
}) {
  const [classId, setClassId] = useState(classes.find(room => room.id === initialClass)?.id ?? classes[0]?.id ?? '');
  const [roster, setRoster] = useState<IdentityRoster | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [issue, setIssue] = useState('');
  const [message, setMessage] = useState('');
  const [accessLost, setAccessLost] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (message) status.current?.focus(); }, [message]);
  const handleFailure = useCallback((result: Failure) => {
    setIssue(result.error);
    if (result.status === 401 || result.status === 403 || result.status === 404) {
      setAccessLost(true);
      setRoster(null);
      setMessage('');
    }
  }, []);

  useEffect(() => {
    if (!classId || accessLost) return;
    let active = true;
    setLoading(true);
    setRoster(null);
    setIssue('');
    readIdentityRoster(classId).then(result => {
      if (!active) return;
      if (result.success) setRoster(result.data);
      else handleFailure(result);
    }).catch(() => {
      if (active) setIssue('Daftar siswa belum dapat dimuat. Coba lagi.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [classId, revision, handleFailure, accessLost]);

  const reload = () => {
    setAccessLost(false);
    setIssue('');
    setRevision(value => value + 1);
  };
  const finish = (text: string) => {
    setMessage(text);
    reload();
  };
  if (!classes.length) return <p className="rounded-xl border p-4 text-sm">Belum ada rombel aktif dalam kewenangan Anda.</p>;
  return <div className="space-y-4">
    <section className="space-y-2 rounded-xl border bg-card p-4">
      <Label htmlFor="identity-class">Rombel</Label>
      <select id="identity-class" className={selectStyle} value={classId} disabled={loading || busy} onChange={event => {
        if (event.target.value === classId) return;
        setRoster(null);
        setMessage('');
        setAccessLost(false);
        setClassId(event.target.value);
      }}>
        {classes.map(room => <option key={room.id} value={room.id}>{room.name} · {room.academicYear}</option>)}
      </select>
    </section>
    {message && <p ref={status} tabIndex={-1} role="status" className="rounded-lg border bg-muted/50 p-3 text-sm font-medium">{message}</p>}
    {issue && <div className="space-y-2 rounded-lg border border-destructive/40 p-3">
      <p role="alert" className="text-sm text-red-700 dark:text-red-300">{issue}</p>
      <Button type="button" variant="outline" className="min-h-11" disabled={busy || loading} onClick={reload}>Muat ulang daftar</Button>
    </div>}
    {loading && !accessLost && <p role="status" className="text-sm text-muted-foreground">Memuat data rombel…</p>}
    {roster && roster.room.id === classId && <>
      <section className="space-y-4 rounded-xl border bg-card p-4 sm:p-5">
        <div className="space-y-1">
          <h2 className="text-lg font-semibold">Pembaruan NISN</h2>
          <p className="text-sm text-muted-foreground">{roster.mode === 'propose'
            ? 'Perubahan Anda masuk ke usulan untuk diperiksa Tata Usaha.'
            : 'Cocokkan perubahan dengan dokumen resmi sebelum menyimpan.'}</p>
        </div>
        {roster.students.length ? <IdentityForm key={classId + ':' + revision}
          roster={roster} initialStudent={initialStudent} busy={busy} setBusy={setBusy} onFailure={handleFailure} onDone={finish} /> :
          <p className="text-sm text-muted-foreground">Rombel ini belum memiliki siswa aktif.</p>}
      </section>
      <IdentityProposals roster={roster} busy={busy} setBusy={setBusy} onFailure={handleFailure} onDone={finish} />
    </>}
  </div>;
}

type FormHooks = {
  roster: IdentityRoster; busy: boolean; setBusy: (busy: boolean) => void;
  onFailure: (failure: Failure) => void; onDone: (message: string) => void;
};

function IdentityForm({ roster, initialStudent, busy, setBusy, onFailure, onDone }: FormHooks & { initialStudent?: string }) {
  const [mode, setMode] = useState<'single' | 'paste'>('single');
  const [studentId, setStudentId] = useState(roster.students.find(student => student.id === initialStudent)?.id ?? '');
  const [nisn, setNisn] = useState('');
  const [paste, setPaste] = useState('');
  const [reference, setReference] = useState('');
  const [preview, setPreview] = useState<{ id: string; changes: IdentityChange[]; rows: IdentityPreview[]; blank: number; unchanged: number } | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [locked, setLocked] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const referenceField = useRef<HTMLInputElement>(null);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  const student = roster.students.find(row => row.id === studentId);

  useEffect(() => { if (preview) previewHeading.current?.focus(); }, [preview]);
  const resetInput = () => { setPreview(null); setErrors([]); setLocked(false); setAttempted(false); };
  const requestPreview = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    resetInput();
    const value = nisn.trim();
    if (mode === 'single' && (!student || !/^[0-9]{10}$/.test(value) || value === student.nisn)) {
      setErrors(['Pilih siswa dan masukkan NISN baru berisi 10 digit.']);
      return;
    }
    const input = mode === 'paste' ? readPastedNisn(paste, roster.students) : {
      changes: student ? [studentIdentityChange(student, value)] : [], errors: [], blank: 0, unchanged: 0,
    };
    if (input.errors.length || !input.changes.length) {
      setErrors(input.errors.length ? input.errors : ['Tempelan ini belum berisi perubahan NISN. Sel kosong mempertahankan nilai lama.']);
      return;
    }
    setBusy(true);
    try {
      const result = await previewStudentIdentities(roster.room.id, input.changes);
      if (!result.success) { onFailure(result); return; }
      setPreview({ id: crypto.randomUUID(), changes: input.changes, rows: result.data.changes, blank: input.blank, unchanged: input.unchanged });
    } catch { setErrors(['Pratinjau belum tersedia. Coba lagi.']); }
    finally { setBusy(false); }
  };

  const save = async () => {
    if (!preview || reference.trim().length < 3 || busy || locked) return;
    setBusy(true);
    setErrors([]);
    setAttempted(true);
    try {
      const result = await saveStudentIdentities(roster.room.id, { requestId: preview.id, changes: preview.changes, reference: reference.trim() });
      if (!result.success) {
        if (result.status === 400 || result.status === 409) setLocked(true);
        else if (result.status >= 500) {
          setErrors(['Penyimpanan belum terkonfirmasi. Ulangi dengan referensi dan pratinjau yang sama.']);
          return;
        }
        onFailure(result);
        return;
      }
      const { count, status } = result.data;
      if (status === 'pending') onDone(count + ' perubahan diajukan untuk verifikasi Tata Usaha.');
      else if (status === 'applied') onDone(count + ' NISN tersimpan. Perbarui draf rapor yang terkait.');
      else onDone('Usulan ini sudah diperiksa dan dikembalikan.');
    } catch { setErrors(['Penyimpanan belum terkonfirmasi. Ulangi dengan referensi dan pratinjau yang sama.']); }
    finally { setBusy(false); }
  };

  return <div className="space-y-4">
    <div role="group" aria-label="Cara mengisi NISN" className="flex flex-wrap gap-2">
      <Button type="button" size="sm" className="min-h-11" variant={mode === 'single' ? 'default' : 'outline'}
        aria-pressed={mode === 'single'} disabled={busy || attempted} onClick={() => { setMode('single'); resetInput(); }}>Per siswa</Button>
      <Button type="button" size="sm" className="min-h-11" variant={mode === 'paste' ? 'default' : 'outline'}
        aria-pressed={mode === 'paste'} disabled={busy || attempted} onClick={() => { setMode('paste'); resetInput(); }}>Tempel dari Excel</Button>
    </div>
    <form onSubmit={requestPreview} className="space-y-3">
      {mode === 'single' ? <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_12rem]">
        <div className="space-y-2">
          <Label htmlFor="identity-student">Siswa</Label>
          <select id="identity-student" className={selectStyle} value={studentId} required disabled={busy || attempted} onChange={event => {
            setStudentId(event.target.value); setNisn(''); resetInput();
          }}>
            <option value="">Pilih siswa</option>
            {roster.students.map(row => <option key={row.id} value={row.id}>{row.name} · {row.nis}</option>)}
          </select>
          {student && <p className="text-sm text-muted-foreground">NISN saat ini <span className="tabular-nums">{student.nisn ?? 'Belum tersedia'}</span></p>}
        </div>
        <div className="space-y-2">
          <Label htmlFor="identity-nisn">NISN baru</Label>
          <Input id="identity-nisn" className="min-h-11 font-mono" inputMode="numeric" autoComplete="off" maxLength={10}
            value={nisn} required disabled={!student || busy || attempted} onChange={event => { setNisn(event.target.value); resetInput(); }} />
        </div>
      </div> : <div className="space-y-2">
        <Label htmlFor="identity-paste">Tempelan NIS dan NISN</Label>
        <p id="identity-paste-guide" className="text-sm text-muted-foreground">Salin dua kolom dari Excel, NIS di kiri dan NISN di kanan. Gunakan format Teks untuk menjaga nol di awal. Sel NISN kosong mempertahankan data tersimpan.</p>
        <Textarea id="identity-paste" rows={5} className="font-mono" aria-describedby="identity-paste-guide"
          maxLength={16000} value={paste} required disabled={busy || attempted} spellCheck={false} onChange={event => { setPaste(event.target.value); resetInput(); }} />
      </div>}
      <Button type="submit" variant="outline" className="min-h-11" disabled={busy || attempted}>Periksa perubahan</Button>
    </form>
    {errors.length > 0 && <ul role="alert" className="list-disc space-y-1 pl-5 text-sm text-red-700 dark:text-red-300">
      {errors.map((error, index) => <li key={index}>{error}</li>)}
    </ul>}
    {preview && <section className="space-y-3 rounded-lg border bg-muted/25 p-3" aria-labelledby="identity-preview">
      <div className="space-y-1">
        <h3 id="identity-preview" ref={previewHeading} tabIndex={-1} className="font-semibold">Pratinjau {preview.rows.length} perubahan</h3>
        {(preview.blank > 0 || preview.unchanged > 0) && <p className="text-sm text-muted-foreground">{preview.blank} sel kosong dan {preview.unchanged} nilai yang sama dilewati.</p>}
      </div>
      <ChangeList rows={preview.rows} />
      <div className="space-y-2">
        <Label htmlFor="identity-reference">Rujukan data resmi</Label>
        <Input id="identity-reference" ref={referenceField} value={reference} disabled={busy || attempted} className="min-h-11"
          placeholder="Contoh Buku Induk 2026/2027" maxLength={250} onChange={event => setReference(event.target.value)} />
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-11" disabled={busy || locked || reference.trim().length < 3} onClick={save}>
          {busy ? 'Memproses…' : roster.mode === 'propose' ? 'Ajukan perubahan' : 'Verifikasi dan simpan NISN'}
        </Button>
        {!attempted && <Button type="button" variant="ghost" className="min-h-11" disabled={busy} onClick={resetInput}>Kembali ke isian</Button>}
      </div>
    </section>}
  </div>;
}

function ChangeList({ rows }: { rows: Array<{ studentId: string; name: string; nis: string; before: string | null; nisn: string }> }) {
  return <ul className="max-h-80 divide-y overflow-y-auto rounded-md border bg-card" aria-label="Rincian perubahan NISN">
    {rows.map(row => <li key={row.studentId} className="grid gap-2 px-3 py-2 text-sm sm:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0 break-words"><strong>{row.name}</strong><p className="text-muted-foreground">NIS {row.nis}</p></div>
      <p className="self-center tabular-nums"><span className="text-muted-foreground">{row.before ?? 'Belum tersedia'}</span> → <strong>{row.nisn}</strong></p>
    </li>)}
  </ul>;
}

function IdentityProposals({ roster, busy, setBusy, onFailure, onDone }: FormHooks) {
  const [selected, setSelected] = useState('');
  const [note, setNote] = useState('');
  const [reject, setReject] = useState(false);
  const [error, setError] = useState('');
  const batch = roster.batches.find(row => row.id === selected);
  const canDecide = roster.mode === 'verify' && Boolean(batch?.changes);
  const decide = async () => {
    if (!batch || !canDecide || busy || (reject && note.trim().length < 3)) return;
    setBusy(true);
    setError('');
    try {
      const result = await decideStudentIdentities(roster.room.id, batch.id, reject ? { action: 'reject', note: note.trim() } : { action: 'approve' });
      if (!result.success) {
        if (result.status === 409) setSelected('');
        onFailure(result);
        return;
      }
      setSelected('');
      setReject(false);
      setNote('');
      onDone(result.data.status === 'applied'
        ? result.data.count + ' NISN disahkan. Perbarui draf rapor yang terkait.'
        : 'Usulan dikembalikan dengan catatan.');
    } catch {
      const message = 'Keputusan belum terkonfirmasi. Muat ulang daftar sebelum memutuskan kembali.';
      setError(message);
      onFailure({ status: 503, error: message });
    }
    finally { setBusy(false); }
  };
  const names = new Map(roster.students.map(row => [row.id, row.name]));
  const statuses = { pending: 'Menunggu verifikasi', applied: 'Tersimpan', rejected: 'Dikembalikan' };
  return <section className="space-y-3 rounded-xl border bg-card p-4 sm:p-5">
    <h2 className="text-lg font-semibold">{roster.mode === 'verify' ? 'Usulan untuk diverifikasi' : 'Usulan Anda'}</h2>
    {!roster.batches.length && <p className="text-sm text-muted-foreground">Belum ada usulan.</p>}
    {roster.pendingOverflow && <p className="text-sm text-muted-foreground">Menampilkan 50 usulan. Muat ulang setelah menuntaskan usulan yang tampil.</p>}
    <ul className="divide-y">
      {roster.batches.map(row => <li key={row.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
        <div className="min-w-0 break-words"><p className="font-medium">{row.reference}</p>
          <p className="text-muted-foreground">{row.total} perubahan · {statuses[row.status]}</p>
          {row.decisionNote && <p>{row.decisionNote}</p>}
        </div>
        {roster.mode === 'verify' && <Button type="button" variant="outline" className="min-h-11" disabled={busy}
          aria-expanded={selected === row.id} onClick={() => { setSelected(row.id); setReject(false); setNote(''); setError(''); }}>Tinjau usulan</Button>}
      </li>)}
    </ul>
    {canDecide && batch?.changes && <div className="space-y-3 rounded-lg border p-3" aria-label="Keputusan usulan">
      <h3 className="font-semibold">Tinjau perubahan dari {batch.reference}</h3>
      <ChangeList rows={batch.changes.map(row => ({ ...row, name: names.get(row.studentId) ?? 'Siswa di luar daftar aktif' }))} />
      {reject && <div className="space-y-2"><Label htmlFor="identity-rejection">Catatan pengembalian</Label>
        <Textarea id="identity-rejection" rows={2} maxLength={250} value={note} disabled={busy} onChange={event => setNote(event.target.value)} />
      </div>}
      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-300">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="button" className="min-h-11" disabled={busy || Boolean(error) || (reject && note.trim().length < 3)} onClick={decide}>
          {reject ? 'Kembalikan usulan' : 'Sahkan dan simpan NISN'}
        </Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => {
          setError('');
          if (reject) setSelected('');
          else setReject(true);
        }}>{reject ? 'Tutup tinjauan' : 'Beri catatan perbaikan'}</Button>
      </div>
    </div>}
  </section>;
}
