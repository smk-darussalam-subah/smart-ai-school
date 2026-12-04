'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

const cases = {
  remedial: 'Remedial / perbaikan nilai', absence: 'Susulan ketidakhadiran', verify: 'Verifikasi kehadiran',
  incident: 'Insiden pengerjaan', late: 'Kiriman terlambat', essay: 'Koreksi esai', review: 'Tinjau hasil', resolved: 'Tindak lanjut tersimpan',
} as const;
type Kind = keyof typeof cases;
type Choice = 'absence' | 'remedial' | 'improvement';
const choiceLabel: Record<Choice, string> = { absence: 'Susulan ketidakhadiran', remedial: 'Remedial pembelajaran', improvement: 'Perbaikan resmi UTS/UAS' };
type Row = { studentId: string; name: string; kind: Kind; score: number | null; gradeId: string | null;
  threshold: number | null; attendance: string | null; answeredCount: number | null; submitted: boolean; choices: Choice[]; version: string;
  decision: { choice: Choice; createdAt: string } | null; schedule: { publishedAt: string | null } | null; hasRemedial: boolean; returnReason: string | null };
type Session = { id: string; title: string; className: string };
type Props = { sessions: Session[]; sessionId: string; selectSession: (id: string) => void;
  onRemedial: (row: { name: string; gradeId: string }) => void; onInspect: (monitor: boolean) => void;
  more: boolean; loadingSessions: boolean; loadMore: () => void; registryError: string | null; retryRegistry: () => void };
const field = 'min-h-11 w-full rounded-lg border border-slate-400 bg-transparent px-3';
const button = 'min-h-11 rounded-lg border border-emerald-700 px-3 text-sm font-semibold text-emerald-800 dark:text-emerald-300';
export default function TeacherFollowUpPanel(props: Props) {
  const { sessionId } = props;
  const [focus, setFocus] = useState<Kind | ''>('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<{ sessionId: string; studentId: string; choice: Choice | ''; note: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [withdrawal, setWithdrawal] = useState<{ key: string; studentId: string; createdAt: string } | null>(null);
  const withdrawalTrigger = useRef<HTMLButtonElement>(null);
  const sessionSelect = useRef<HTMLSelectElement>(null);
  const [feedback, setFeedback] = useState<{ sessionId: string; error: boolean; message: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; rows?: Row[]; error?: string } | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const key = sessionId + '/' + refresh;
    fetch('/api/backend/exam-schedule/' + sessionId + '/teacher-follow-ups', { cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok || response.redirected) throw new Error([401,403,404].includes(response.status) || response.redirected
          ? 'Sesi atau izin Guru sudah berubah. Periksa kembali penugasan Anda.' : 'Daftar belum dapat dimuat.');
        const rows: Row[] = await response.json();
        if (!Array.isArray(rows)) throw new Error('Daftar belum dapat dimuat.');
        if (!controller.signal.aborted) setResult({ key, rows });
      }).catch(error => { if (!controller.signal.aborted) setResult({ key, error: error instanceof Error
        ? error.message : 'Daftar belum tersedia. Periksa izin atau coba lagi.' }); });
    return () => controller.abort();
  }, [sessionId, refresh]);
  const current = result?.key === sessionId + '/' + refresh ? result : null;
  const rows = current?.rows;
  const withdrawable = withdrawal && current?.key === withdrawal.key ? rows?.find(row =>
    row.studentId === withdrawal.studentId && row.decision?.createdAt === withdrawal.createdAt &&
    !row.schedule && !row.hasRemedial) : undefined;
  const shown = useMemo(() => rows?.filter(r => (!focus || r.kind === focus) &&
    r.name.toLocaleLowerCase('id').includes(search.trim().toLocaleLowerCase('id'))) ?? [], [rows, focus, search]);
  async function save(row: Row) {
    if (!selected?.choice || selected.sessionId !== sessionId || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/backend/exam-schedule/' + sessionId + '/teacher-follow-ups/' + row.studentId, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ choice: selected.choice, version: row.version, note: selected.note || undefined }),
      });
      if (response.redirected || [401, 403, 404, 409].includes(response.status)) {
        setRefresh(n => n + 1);
        setSelected(null);
        setFeedback({ sessionId, error: true, message: 'Akses atau kondisi siswa berubah. Periksa kembali daftar terbaru.' });
        return;
      }
      if (!response.ok) throw new Error();
      const saved: Row = await response.json();
      if (!saved.decision || saved.studentId !== row.studentId) throw new Error();
      setResult(previous => previous?.key === sessionId + '/' + refresh && previous.rows
        ? { ...previous, rows: previous.rows.map(item => item.studentId === row.studentId ? saved : item) } : previous);
      setSelected(null);
      setFeedback({ sessionId, error: false, message: 'Tindak lanjut tersimpan.' });
    } catch {
      setFeedback({ sessionId, error: true, message: 'Penyimpanan belum terkonfirmasi. Coba lagi untuk memeriksa keputusan yang sama.' });
    } finally {
      setSaving(false);
    }
  }

  async function withdraw(row: Row) {
    if (saving || !row.decision) return;
    setSaving(true);
    try {
      const response = await fetch('/api/backend/exam-schedule/' + sessionId + '/teacher-follow-ups/' + row.studentId + '/withdraw', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ createdAt: row.decision.createdAt }),
      });
      if (response.redirected || !response.ok) throw new Error();
      setFeedback({ sessionId, error: false, message: 'Keputusan ditarik. Daftar diperbarui.' });
    } catch {
      setFeedback({ sessionId, error: true, message: 'Penarikan belum berhasil. Periksa status keputusan terbaru.' });
    } finally {
      setRefresh(n => n + 1);
      setSaving(false);
    }
  }

  return <section className="space-y-4" aria-label="Tindak lanjut hasil ujian">
    <h3 className="text-base font-bold">Tindak lanjut hasil ujian</h3>
    <div className="grid gap-3 sm:grid-cols-2">
      <label>Ujian asal<select ref={sessionSelect} className={field} value={sessionId} onChange={e => {
        setSelected(null);
        setWithdrawal(null);
        props.selectSession(e.target.value);
      }}>
        <option value="">Pilih sesi UTS / UAS</option>
        {props.sessions.map(s => <option key={s.id} value={s.id}>{s.title} · {s.className}</option>)}
      </select></label>
      <label>Fokus tindak lanjut<select className={field} value={focus} onChange={e=>setFocus(e.target.value as Kind | '')}>
        <option value="">Semua jenis</option>{Object.entries(cases).map(([key,label])=>
          <option key={key} value={key}>{label}{rows ? ' (' + rows.filter(r=>r.kind===key).length + ')' : ''}</option>)}
      </select></label>
    </div>
    {feedback?.sessionId === sessionId && <p role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    {props.registryError && <p role="alert">{props.registryError} <button type="button" className={button} onClick={props.retryRegistry}>Muat ulang sesi</button></p>}
    {props.more && <button type="button" className={button} disabled={props.loadingSessions} onClick={props.loadMore}>Muat sesi lainnya</button>}
    {!sessionId ? <p role="status">{props.loadingSessions ? 'Memuat daftar sesi…' : 'Pilih ujian asal untuk melihat peserta yang perlu ditindaklanjuti.'}</p>
      : current?.error ? <p role="alert">{current.error} <button className={button} onClick={()=>setRefresh(n=>n+1)}>Coba lagi</button></p>
      : !rows ? <p role="status">Memuat peserta…</p> : <>
      <label className="block">Cari siswa<input className={field} type="search" value={search} onChange={e=>setSearch(e.target.value)} /></label>
      <p role="status">{shown.length} siswa sesuai pilihan</p>
      <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">{shown.map(row => {
        const active = selected?.sessionId === sessionId && selected.studentId === row.studentId ? selected : null;
        const canOpenRemedial = row.gradeId && (row.decision?.choice === 'remedial' || row.hasRemedial);
        return <li key={row.studentId} className="space-y-3 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <strong>{row.name}</strong><p>{cases[row.kind]}</p>
              <small>Presensi {row.attendance ?? 'belum dicatat'} · {row.submitted ? 'Terkirim' : 'Belum terkirim'}
                {row.answeredCount !== null && ' · ' + row.answeredCount + ' jawaban'}
                {row.score !== null && ' · Nilai ' + row.score + (row.threshold !== null ? ' / KKTP ' + row.threshold : '')}</small>
              {row.returnReason && <p className="break-words text-sm">Dikembalikan Panitia · {row.returnReason}</p>}
              {row.decision && <p className="text-sm font-semibold">{choiceLabel[row.decision.choice]} · {row.schedule
                ? row.schedule.publishedAt ? 'Jadwal terbit' : 'Draf tersedia'
                : row.decision.choice === 'remedial' ? row.hasRemedial ? 'Remedial sudah disiapkan' : 'Ditangani Guru' : 'Menunggu Panitia'}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              {!row.decision && row.choices.length > 0 && <button type="button" aria-expanded={Boolean(active)} className={button}
                disabled={saving} onClick={() => setSelected(active ? null : { sessionId, studentId: row.studentId,
                  choice: row.choices.length === 1 ? row.choices[0] ?? '' : '', note: '' })}>
                {row.kind === 'absence' ? 'Usulkan susulan' : 'Pilih tindak lanjut'}
              </button>}
              {canOpenRemedial && <button type="button" className={button} onClick={() => props.onRemedial({ name: row.name, gradeId: row.gradeId! })}>
                Buka remedial
              </button>}
              {row.decision && !row.schedule && !row.hasRemedial && <button type="button" className={button} disabled={saving}
                onClick={event => {
                  if (!current || !row.decision) return;
                  withdrawalTrigger.current = event.currentTarget;
                  setWithdrawal({ key: current.key, studentId: row.studentId, createdAt: row.decision.createdAt });
                }}>Tarik keputusan</button>}
              {['essay', 'review', 'verify', 'incident', 'late'].includes(row.kind) && <button type="button" className={button}
                onClick={() => props.onInspect(!['essay','review'].includes(row.kind))}>
                {['essay', 'review'].includes(row.kind) ? 'Buka koreksi sesi' : 'Periksa monitor sesi'}
              </button>}
            </div>
          </div>
          {active && !row.decision && <form className="space-y-3 rounded-lg border border-[var(--staff-line,#cbd5e1)] p-3"
            onSubmit={e => { e.preventDefault(); void save(row); }}>
            <label className="block">Jalur tindak lanjut
              <select className={field} value={active.choice} disabled={saving}
                onChange={e => setSelected({ ...active, choice: e.target.value as Choice | '' })}>
                <option value="">Pilih jalur</option>
                {row.choices.map(choice => <option key={choice} value={choice}>{choiceLabel[choice]}</option>)}
              </select>
            </label>
            {active.choice && <p className="text-sm">{{
              absence: 'Panitia menyiapkan jadwal. Nilai resmi mengikuti hasil susulan.',
              remedial: 'Jika lulus dan difinalisasi, nilai sumber menjadi KKTP.',
              improvement: 'Panitia menyiapkan jadwal. Nilai akhir memakai rata-rata nilai awal dan susulan, dengan KKTP sebagai batas bawah.',
            }[active.choice]}</p>}
            <label className="block">Catatan Guru (opsional)
              <textarea className={field + ' py-2'} value={active.note} maxLength={500} disabled={saving}
                onChange={e => setSelected({ ...active, note: e.target.value })} />
            </label>
            <button type="submit" className={button} disabled={!active.choice || saving}>{saving ? 'Menyimpan…' : 'Simpan tindak lanjut'}</button>
          </form>}
        </li>;
      })}</ul></>}
    <ConfirmDialog
      open={Boolean(withdrawable)}
      onOpenChange={open => { if (!open) setWithdrawal(null); }}
      title="Tarik keputusan tindak lanjut?"
      description={`Keputusan untuk ${withdrawable?.name ?? 'siswa ini'} akan ditarik.`}
      confirmLabel="Tarik keputusan"
      restoreFocus={() => {
        const trigger = withdrawalTrigger.current;
        if (trigger?.isConnected && !trigger.disabled) trigger.focus();
        else sessionSelect.current?.focus();
      }}
      onConfirm={async () => { if (withdrawable) await withdraw(withdrawable); }}
    />
  </section>;
}
