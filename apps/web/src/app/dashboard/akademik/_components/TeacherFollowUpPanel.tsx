'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import FollowUpPackagePicker from './FollowUpPackagePicker';
import TeacherFollowUpGroups, { type TeacherGroupFilters } from './TeacherFollowUpGroups';
import TeacherDirectFollowUpSchedule from './TeacherDirectFollowUpSchedule';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';

const cases = {
  remedial: 'Nilai di bawah KKTP', absence: 'Susulan ketidakhadiran', verify: 'Verifikasi kehadiran',
  incident: 'Insiden pengerjaan', late: 'Kiriman terlambat', essay: 'Koreksi esai', review: 'Tinjau hasil', resolved: 'Tindak lanjut tersimpan',
} as const;
type Kind = keyof typeof cases;
type Filter = 'remedial' | 'absence' | 'improvement' | 'incident' | 'review';
const filters: Record<Filter,string> = {
  remedial: 'Remedial', absence: 'Susulan', improvement: 'Perbaikan', incident: 'Gangguan', review: 'Perlu ditinjau',
};
type Choice = 'absence' | 'remedial' | 'improvement' | 'continuation';
const choiceLabel: Record<Choice, string> = { absence: 'Susulan penuh', remedial: 'Remedial pembelajaran', improvement: 'Perbaikan resmi UTS/UAS', continuation: 'Lanjutan karena gangguan' };
type Row = { studentId: string; name: string; responseId?: string | null; kind: Kind; score: number | null; gradeId: string | null;
  threshold: number | null; attendance: string | null; answeredCount: number | null; submitted: boolean; choices: Choice[]; version: string;
  lastSavedAt?: string | null; remainingCount?: number | null; savedCount?: number | null;
  attendanceRecordedAt?: string | null; incidentCount?: number; officialElsewhere?: boolean;
  requiresTeacherConfirmation?: boolean;
  decision: { choice: Choice; createdAt: string; evidenceVersion: string; packageId?: string | null } | null;
  schedule: { publishedAt: string | null } | null; hasRemedial: boolean; returnReason: string | null };
function needsReview(row: Row) {
  return !row.schedule && !row.hasRemedial && Boolean(row.decision && row.decision.evidenceVersion !== row.version);
}
function isDirectChoice(choice: Choice | '') {
  return choice === 'absence' || choice === 'continuation';
}
function allowsChoice(row: Row, choice: Choice) {
  return row.choices.includes(choice) || (choice === 'absence' && row.requiresTeacherConfirmation && !row.schedule);
}
function inFilter(row: Row, filter: Filter) {
  if (filter === 'absence') return row.kind === 'absence' || Boolean(row.requiresTeacherConfirmation) || row.decision?.choice === 'absence';
  if (filter === 'review') return needsReview(row) || ['verify', 'late', 'essay', 'review'].includes(row.kind);
  if (filter === 'improvement') return row.decision?.choice === 'improvement' || (!row.decision && row.choices.includes('improvement'));
  if (filter === 'remedial') return row.kind === 'remedial' && row.decision?.choice !== 'improvement';
  return row.kind === filter;
}
type Session = { id: string; title: string; className: string; subject?: string; threshold?: number | null };
export type FollowUpInspection = {
  responseId?: string | null; name: string; kind: 'late' | 'essay' | 'review' | 'incident' | 'verify' | 'changed';
};
type GroupIntent = {
  sessionId: string; packageId: string; participants: Pick<Row, 'studentId' | 'version'>[];
};
type Props = { sessions: Session[]; sessionId: string; selectSession: (id: string) => void;
  onRemedial: (row: { name: string; gradeId: string; sessionId: string; studentId: string }) => void; onInspect: (target: FollowUpInspection) => void; refreshed?: number; onBank?: () => void;
  more: boolean; loadingSessions: boolean; loadMore: () => void; registryError: string | null; retryRegistry: () => void };
const field = 'min-h-11 w-full rounded-lg border border-slate-400 bg-transparent px-3';
const timeWib = new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit'});
const button = 'min-h-11 rounded-lg border border-emerald-700 px-3 text-sm font-semibold text-emerald-800 dark:text-emerald-300';
export default function TeacherFollowUpPanel(props: Props) {
  const { sessionId } = props;
  const origin = props.sessions.find(session => session.id === sessionId);
  const [mode, setMode] = useState<'origin' | 'groups'>('origin');
  const [groupFilters, setGroupFilters] = useState<TeacherGroupFilters>({ category: 'all', className: '' });
  const [focus, setFocus] = useState<Filter | ''>('');
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<{ sessionId: string; studentId: string; choice: Choice | ''; note: string; packageId: string; confirmedVersion: string | null } | null>(null);
  const [saving, setSaving] = useState(false);
  const [batch, setBatch] = useState<{ choice: 'absence' | 'improvement'; ids: string[]; packageId: string } | null>(null);
  const [groupIntent, setGroupIntent] = useState<GroupIntent | null>(null);
  const [withdrawal, setWithdrawal] = useState<{ key: string; studentId: string; createdAt: string } | null>(null);
  const withdrawalTrigger = useRef<HTMLButtonElement>(null);
  const sessionSelect = useRef<HTMLSelectElement>(null);
  const [feedback, setFeedback] = useState<{ sessionId: string; error: boolean; message: string } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; rows?: Row[]; error?: string } | null>(null);
  const revision = props.refreshed ?? 0;
  useEffect(() => {
    if (!sessionId || mode !== 'origin') return;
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
  }, [sessionId, refresh, mode, revision]);
  const current = result?.key === sessionId + '/' + refresh ? result : null;
  const rows = current?.rows;
  const pendingGroup = groupIntent?.sessionId === sessionId ? groupIntent : null;
  const locked = saving || Boolean(pendingGroup);
  const withdrawable = withdrawal && current?.key === withdrawal.key ? rows?.find(row =>
    row.studentId === withdrawal.studentId && row.decision?.createdAt === withdrawal.createdAt &&
    !row.schedule && !row.hasRemedial) : undefined;
  const shown = useMemo(() => rows?.filter(r => (!focus || inFilter(r, focus)) &&
    r.name.toLocaleLowerCase('id').includes(search.trim().toLocaleLowerCase('id'))) ?? [], [rows, focus, search]);
  const eligible = batch ? (rows ?? []).filter(row => !row.decision && allowsChoice(row, batch.choice)) : [];
  const group = eligible.filter(row => batch?.ids.includes(row.studentId));
  const visibleEligible = shown.filter(row => eligible.includes(row));
  function finishDirect(published = true) {
    setSelected(null);
    setBatch(null);
    setSaving(false);
    setRefresh(n => n + 1);
    setFeedback(published ? { sessionId, error: false, message: 'Jadwal terbit. Siswa dapat melihatnya di Jadwal Ujian.' } : null);
    requestAnimationFrame(() => sessionSelect.current?.focus());
  }

  async function approveGroup() {
    if (saving) return;
    let intent = pendingGroup;
    if (!intent) {
      if (batch?.choice !== 'improvement' || !batch.packageId || !group.length) return;
      intent = { sessionId, packageId: batch.packageId,
        participants: group.map(({ studentId, version }) => ({ studentId, version })) };
      setGroupIntent(intent);
    }
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/backend/exam-schedule/' + intent.sessionId + '/teacher-follow-ups/approve-group', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ choice: 'improvement', packageId: intent.packageId, participants: intent.participants }),
      });
      if (response.redirected || (response.status >= 400 && response.status < 500 && response.status !== 429)) {
        setGroupIntent(null);
        setBatch(null); setRefresh(n=>n+1);
        setFeedback({ sessionId,error:true,message:'Akses atau keadaan peserta berubah. Periksa kembali daftar terbaru.' });
        return;
      }
      if (!response.ok) throw new Error();
      const receipt: { approved?: number } = await response.json();
      if (receipt.approved !== intent.participants.length) throw new Error();
      setGroupIntent(null);
      setBatch(null); setRefresh(n=>n+1);
      setFeedback({ sessionId,error:false,message:receipt.approved+' peserta dikirim ke Panitia.' });
    } catch {
      setFeedback({ sessionId,error:true,message:'Pengiriman belum terkonfirmasi. Coba lagi dengan pilihan yang sama.' });
    } finally { setSaving(false); }
  }

  async function save(row: Row) {
    if (!selected?.choice || selected.sessionId !== sessionId || saving) return;
    if (isDirectChoice(selected.choice) || (selected.choice === 'improvement' && !selected.packageId)) return;
    setSaving(true);
    setFeedback(null);
    try {
      const response = await fetch('/api/backend/exam-schedule/' + sessionId + '/teacher-follow-ups/' + row.studentId, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ choice: selected.choice, version: row.version, note: selected.note || undefined,
          packageId: selected.packageId || undefined }),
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
    <div role="group" aria-label="Tampilan tindak lanjut" className="flex flex-wrap gap-2">
      <button type="button" aria-pressed={mode === 'origin'} disabled={locked}
        className={button + (mode === 'origin' ? ' bg-[var(--staff-inset)]' : '')}
        onClick={() => setMode('origin')}>Ujian asal</button>
      <button type="button" aria-pressed={mode === 'groups'} disabled={locked}
        className={button + (mode === 'groups' ? ' bg-[var(--staff-inset)]' : '')}
        onClick={() => { setMode('groups'); setSelected(null); setBatch(null); setWithdrawal(null); }}>Kelompok mapel saya</button>
    </div>
    {mode === 'groups' ? <TeacherFollowUpGroups filters={groupFilters} onFilters={setGroupFilters} classes={props.sessions.map(session => session.className)} origins={props.sessions.map(session => session.id)} onInspect={id => { props.selectSession(id); setMode('origin'); }} /> : <>
    <div className="rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)] p-4">
      <label className="grid gap-1 text-sm font-semibold">Ujian asal<select ref={sessionSelect} className={field} value={sessionId} disabled={locked} onChange={e => {
        setSelected(null);
        setBatch(null);
        setWithdrawal(null);
        props.selectSession(e.target.value);
      }}>
        <option value="">Pilih sesi UTS / UAS</option>
        {props.sessions.map(s => <option key={s.id} value={s.id}>{s.title} · {s.className}</option>)}
      </select></label>
      {origin && <p className="mt-2 break-words text-sm text-[var(--staff-muted)]">{[origin.subject, origin.className,
        origin.threshold != null ? 'KKTP ' + origin.threshold : null].filter(Boolean).join(' · ')}</p>}
    </div>
    {feedback?.sessionId === sessionId && <p role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    {pendingGroup && saving && <p role="status">Mengirim {pendingGroup.participants.length} peserta ke Panitia…</p>}
    {pendingGroup && !saving && <button type="button" className={button} onClick={() => void approveGroup()}>
      Coba lagi kirim {pendingGroup.participants.length} peserta
    </button>}
    {props.registryError && <p role="alert">{props.registryError} <button type="button" className={button} onClick={props.retryRegistry}>Muat ulang sesi</button></p>}
    {props.more && <button type="button" className={button} disabled={props.loadingSessions} onClick={props.loadMore}>Muat sesi lainnya</button>}
    {!sessionId ? <p role="status">{props.loadingSessions ? 'Memuat daftar sesi…' : 'Pilih ujian asal untuk melihat peserta yang perlu ditindaklanjuti.'}</p>
      : current?.error ? <p role="alert">{current.error} <button className={button} onClick={()=>setRefresh(n=>n+1)}>Coba lagi</button></p>
      : !rows ? <p role="status">Memuat peserta…</p> : <>
      {rows.length > 0 && <div role="group" aria-label="Fokus tindak lanjut" className="flex flex-wrap gap-2">
        <button type="button" aria-pressed={focus === ''} className={button + (focus === '' ? ' bg-[var(--staff-inset)]' : '')}
          disabled={locked} onClick={() => setFocus('')}>Semua · {rows.length}</button>
        {(Object.entries(filters) as [Filter, string][]).map(([key, label]) =>
          <button key={key} type="button" aria-pressed={focus === key} disabled={locked}
            className={button + (focus === key ? ' bg-[var(--staff-inset)]' : '')} onClick={() => setFocus(key)}>
            {label} · {rows.filter(row => inFilter(row, key)).length}
          </button>)}
      </div>}
      <label className="grid gap-1 text-sm font-semibold">Cari siswa<input className={field} type="search" value={search} disabled={locked} onChange={e=>setSearch(e.target.value)} /></label>
      <div className="flex flex-wrap items-center justify-between gap-2"><p role="status">{shown.length} siswa sesuai pilihan</p>
        {shown.some(row=>!row.decision && (allowsChoice(row, 'absence') || row.choices.includes('improvement'))) &&
          <button type="button" aria-expanded={Boolean(batch)} className={button} disabled={locked}
            onClick={()=>{setSelected(null);setBatch(batch ? null : {choice:shown.some(row=>!row.decision && allowsChoice(row, 'absence'))
              ? 'absence' : 'improvement',ids:[],packageId:''});}}>
            {batch ? 'Batal pilih kelompok' : 'Siapkan kelompok'}
          </button>}
      </div>
      {batch && <section aria-label="Siapkan kelompok tindak lanjut" className="space-y-2 rounded-lg border border-[var(--staff-line)] p-3">
        <label className="grid gap-1 sm:max-w-md">Kategori kelompok
          <select className={field} value={batch.choice} disabled={locked} onChange={event=>setBatch({
            choice:event.target.value==='improvement'?'improvement':'absence',ids:[],packageId:'',
          })}>
            <option value="absence">Susulan penuh</option><option value="improvement">Perbaikan resmi UTS/UAS</option>
          </select>
        </label>
        {eligible.length ? <><button type="button" className={button} disabled={locked || !visibleEligible.length}
          onClick={() => setBatch({ ...batch, ids: [...new Set([...batch.ids, ...visibleEligible.map(row => row.studentId)])].slice(0, 50) })}>
          Pilih peserta yang tampil</button>
          <FollowUpPackagePicker sessionId={sessionId} value={batch.packageId} disabled={locked} onBank={props.onBank}
            onChange={packageId=>setBatch(current=>current ? {...current,packageId} : current)} />
          {batch.choice === 'absence'
            ? <TeacherDirectFollowUpSchedule key={sessionId + '/group'} sessionId={sessionId} choice="absence"
              packageId={batch.packageId} participants={group} onBusy={setSaving} onPublished={finishDirect} onReload={() => finishDirect(false)} />
            : !pendingGroup && <section aria-label="Ringkasan pengiriman ke Panitia" className="space-y-2 rounded-lg bg-[var(--staff-inset)] p-3 text-sm">
              <strong>Perbaikan resmi · {group.length} peserta</strong>
              {origin && <p className="break-words">Ujian asal · {origin.title}</p>}
              <p>Panitia akan menetapkan jadwal. Nilai resmi diperbarui setelah Guru memfinalisasi hasil.</p>
              {group.length > 0 && <details><summary className="min-h-11 cursor-pointer py-3">Periksa peserta terpilih</summary>
                <ul className="space-y-1">{group.map(row => <li key={row.studentId}>{row.name}</li>)}</ul></details>}
              <button type="button" className={button} disabled={!batch.packageId || !group.length || saving} onClick={()=>void approveGroup()}>
                Kirim {group.length} peserta ke Panitia
              </button>
            </section>}</> : <p role="status">Belum ada peserta siap pada kategori dan filter ini.</p>}
      </section>}
      <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">{shown.map(row => {
        const active = selected?.sessionId === sessionId && selected.studentId === row.studentId ? selected : null;
        const canConfirm = row.requiresTeacherConfirmation && !row.schedule;
        const canOpenRemedial = row.gradeId && (row.decision?.choice === 'remedial' || row.hasRemedial);
        const pendingDirect = row.decision && isDirectChoice(row.decision.choice) && !row.schedule &&
          !needsReview(row) && allowsChoice(row, row.decision.choice);
        const inspectKind = row.kind === 'late' || row.kind === 'essay' ? row.kind : needsReview(row) ? 'changed'
          : row.kind === 'review' || row.kind === 'incident' || (row.kind === 'verify' && !row.requiresTeacherConfirmation) ? row.kind : null;
        return <li key={row.studentId} className="space-y-3 py-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              {batch && eligible.includes(row) && <label className="flex min-h-11 items-center gap-2">
                <input type="checkbox" checked={batch.ids.includes(row.studentId)}
                  disabled={locked || (!batch.ids.includes(row.studentId) && batch.ids.length>=50)}
                  onChange={event=>setBatch({...batch,ids:event.target.checked ? [...batch.ids,row.studentId]
                    : batch.ids.filter(id=>id!==row.studentId)})}/><strong>{row.name}</strong>
              </label>}
              {(!batch || !eligible.includes(row)) && <strong>{row.name}</strong>}
              <p>{row.requiresTeacherConfirmation ? 'Belum mengerjakan ujian asal' : cases[row.kind]}</p>
              {(row.kind === 'absence' || canConfirm) && !row.schedule && <p className="text-sm font-semibold">Tanpa nilai</p>}
              {row.kind === 'verify' && !row.requiresTeacherConfirmation && !row.officialElsewhere && <p className="text-sm">
                Periksa riwayat pengerjaan dan kiriman di monitor sebelum menentukan tindak lanjut.
              </p>}
              <small className="text-[var(--staff-muted)]">Presensi {row.attendance ?? 'belum dicatat'} · {row.submitted ? 'Terkirim' : 'Belum terkirim'}
                {row.answeredCount !== null && ' · ' + row.answeredCount + ' jawaban'}
                {row.score !== null && ' · Nilai ' + row.score + (row.threshold !== null ? ' / KKTP ' + row.threshold : '')}</small>
              {row.officialElsewhere && !row.schedule && <p className="text-sm font-semibold">Nilai resmi sudah tercatat. Periksa Gradebook.</p>}
              {row.returnReason && <p className="break-words text-sm">Dikembalikan Panitia · {row.returnReason}</p>}
              {needsReview(row) && <p className="text-sm font-semibold text-amber-900 dark:text-amber-200">
                Bukti atau nilai sumber berubah. Tarik keputusan, lalu tinjau dan ajukan kembali.
              </p>}
              {row.decision && <p className="text-sm font-semibold">{choiceLabel[row.decision.choice]} · {row.schedule
                ? row.schedule.publishedAt ? 'Jadwal terbit' : 'Draf tersedia'
                : row.decision.choice === 'remedial' ? row.hasRemedial ? 'Remedial sudah disiapkan' : 'Ditangani Guru'
                : isDirectChoice(row.decision.choice) ? 'Perlu dijadwalkan' : 'Menunggu Panitia'}</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              {!batch && (pendingDirect || (!row.decision && (row.choices.length > 0 || canConfirm))) && <button type="button" aria-expanded={Boolean(active)} className={button}
                disabled={saving} onClick={() => setSelected(active ? null : { sessionId, studentId: row.studentId,
                  choice: row.decision?.choice ?? (canConfirm ? 'absence' : row.choices.length === 1 ? row.choices[0] ?? '' : ''), note: '',
                  packageId: row.decision?.packageId ?? '', confirmedVersion: null })}>
                {canConfirm ? 'Konfirmasi dan jadwalkan susulan' : row.kind === 'absence' ? 'Jadwalkan susulan' : row.kind === 'incident' ? 'Tinjau bukti' : 'Siapkan tindak lanjut'}
              </button>}
              {canOpenRemedial && <button type="button" className={button} disabled={locked} onClick={() => props.onRemedial({ name: row.name, gradeId: row.gradeId!, sessionId, studentId: row.studentId })}>
                Buka remedial
              </button>}
              {row.decision && !row.schedule && !row.hasRemedial && <button type="button" className={button} disabled={locked}
                onClick={event => {
                  if (!current || !row.decision) return;
                  withdrawalTrigger.current = event.currentTarget;
                  setWithdrawal({ key: current.key, studentId: row.studentId, createdAt: row.decision.createdAt });
                }}>Tarik keputusan</button>}
              {inspectKind && <button type="button" className={button} disabled={locked}
                onClick={() => props.onInspect({ kind: inspectKind, name: row.name, responseId: row.responseId })}>
                {inspectKind === 'late' ? 'Tinjau kiriman' : inspectKind === 'essay' ? 'Buka koreksi esai'
                  : inspectKind === 'changed' ? 'Periksa bukti terbaru'
                  : inspectKind === 'review' ? 'Tinjau hasil siswa' : 'Periksa monitor sesi'}
              </button>}
            </div>
          </div>
          {active && (!row.decision || pendingDirect) && <form className="space-y-3 rounded-lg border border-[var(--staff-line,#cbd5e1)] p-3"
            onSubmit={e => { e.preventDefault(); void save(row); }}>
            {row.choices.length > 1 && !row.decision && <label className="block">Jalur tindak lanjut
              <select className={field} value={active.choice} disabled={saving}
                onChange={e => setSelected({ ...active, choice: e.target.value as Choice | '', packageId: '', confirmedVersion: null })}>
                <option value="">Pilih jalur</option>
                {row.choices.map(choice => <option key={choice} value={choice}>{choiceLabel[choice]}</option>)}
              </select>
            </label>}
            {active.choice && <p className="text-sm">{{
              absence: 'Pilih paket dan slot ujian, lalu terbitkan. Hasil susulan dicatat setelah finalisasi.',
              remedial: 'Jika lulus dan difinalisasi, nilai sumber menjadi KKTP.',
              improvement: 'Panitia menyiapkan jadwal. Nilai akhir memakai rata-rata nilai awal dan susulan, dengan KKTP sebagai batas bawah.',
              continuation: 'Periksa bukti gangguan sebelum memilih slot. Siswa hanya mengerjakan soal tersisa.',
            }[active.choice]}</p>}
            {(active.choice === 'absence' || active.choice === 'improvement') && <FollowUpPackagePicker
              key={sessionId + row.studentId} sessionId={sessionId} value={active.packageId} disabled={saving || Boolean(row.decision?.packageId)} onBank={props.onBank}
              onChange={packageId=>setSelected(current=>current && current.studentId===row.studentId ? {...current,packageId} : current)} />}
            {active.choice === 'continuation' && <div className="space-y-2 rounded-lg border border-[var(--staff-line)] p-3 text-sm">
              <h4 className="font-bold">Periksa bukti gangguan · {row.name}</h4>
              <p className="rounded-lg bg-[var(--staff-inset)] p-3"><strong>{row.savedCount ?? 0} jawaban terkunci</strong> · {row.remainingCount ?? 0} soal tersisa</p>
              <dl className="grid gap-2 sm:grid-cols-2">
                <div><dt className="text-[var(--staff-muted)]">Presensi ujian</dt>
                  <dd className="font-semibold">Hadir{row.attendanceRecordedAt ? ' · ' + timeWib.format(new Date(row.attendanceRecordedAt)) + ' WIB' : ''}</dd></div>
                <div><dt className="text-[var(--staff-muted)]">Gangguan tercatat</dt><dd className="font-semibold">{row.incidentCount ?? 0} insiden terbuka</dd></div>
                <div><dt className="text-[var(--staff-muted)]">Simpan terakhir di server</dt>
                  <dd className="font-semibold">{row.lastSavedAt ? timeWib.format(new Date(row.lastSavedAt)) + ' WIB' : '—'}</dd></div>
                <div><dt className="text-[var(--staff-muted)]">Status kiriman</dt><dd className="font-semibold">Belum terkirim</dd></div>
              </dl>

              <label className="flex min-h-11 cursor-pointer items-center gap-2">
                <input type="checkbox" checked={active.confirmedVersion === row.version} disabled={saving}
                  onChange={event=>setSelected({...active,confirmedVersion:event.target.checked ? row.version : null})} />
                Saya telah memeriksa presensi, insiden, dan jawaban tersimpan.
              </label>
            </div>}
            {!isDirectChoice(active.choice) && <>
              <label className="block">Catatan Guru (opsional)
                <textarea className={field + ' py-2'} value={active.note} maxLength={500} disabled={saving}
                  onChange={e => setSelected({ ...active, note: e.target.value })} />
              </label>
              <button type="submit" className={button}
                disabled={!active.choice || saving || (active.choice === 'improvement' && !active.packageId)}>
                {saving ? 'Menyimpan…' : active.choice === 'remedial' ? 'Simpan tindak lanjut' : 'Kirim ke Panitia'}
              </button>
            </>}
          </form>}
          {active && (active.choice === 'absence' || active.choice === 'continuation') && (!row.decision || pendingDirect) &&
            <TeacherDirectFollowUpSchedule key={sessionId + row.studentId + active.choice} sessionId={sessionId}
              choice={active.choice} packageId={active.packageId} participants={[row]} confirmed={active.confirmedVersion === row.version}
              onBusy={setSaving} onPublished={finishDirect} onReload={() => finishDirect(false)} />}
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
    </>}
  </section>;
}
