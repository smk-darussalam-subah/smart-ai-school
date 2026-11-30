'use client';

import { Check, Circle, Clock3, TriangleAlert } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { assessmentRequest, AssessmentRequestError, programButton, programField, programPrimary } from './assessment-program-client';

export type ExamParticipantTarget = { sessionId: string; studentId: string; name: string };
export type ExamAttendance = 'hadir' | 'izin' | 'sakit' | 'alpha';
export const examAttendanceLabels: Record<ExamAttendance, string> = { hadir: 'Hadir', izin: 'Izin', sakit: 'Sakit', alpha: 'Tidak hadir' };
export function examAttendanceLabel(status?: ExamAttendance | null) { return status ? examAttendanceLabels[status] : 'Belum dicek'; }

export function ExamParticipantStatus({ label }: { label: string }) {
  const [Icon, colors] = label === 'Terkirim' ? [Check, 'bg-[#ffe0bf] text-[#873913]']
    : label === 'Mengerjakan' ? [Circle, 'bg-emerald-100 text-emerald-900']
    : label === 'Belum mulai' ? [Clock3, 'bg-amber-100 text-amber-950']
    : [TriangleAlert, 'bg-slate-100 text-slate-800'];
  return <span className={'inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold ' + colors}>
    <Icon className="size-4 shrink-0" aria-hidden />{label}
  </span>;
}
type Incident = { id: string; kind: string; reason: string; createdAt: string; resolvedAt: string | null; decisionNote: string | null };
type Snapshot = { counts: Record<string,number>; signals: { id: string; type: string; receivedAt: string }[];
  incidents: Incident[]; canReport: boolean; canResolve: boolean; recovery: 'requested' | 'issued' | null; canIssueRecovery: boolean };
const signalLabel: Record<string, string> = {
  visibility_hidden: 'Halaman tersembunyi', window_blur: 'Hilang fokus', offline: 'Koneksi terputus',
  online: 'Koneksi pulih', fullscreen_exit: 'Keluar layar penuh', pagehide: 'Halaman ditinggalkan',
  observation: 'Pengamatan petugas', screenshot_report: 'Cuplikan layar dilaporkan', device_request: 'Permintaan bantuan perangkat',
};
const clock = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' });
const muted = 'text-[var(--staff-muted,#475569)]';
const formatClock = (moment: string) => clock.format(new Date(moment)) + ' WIB';

export function ExamParticipantDetails({ target, onClose, restore }: {
  target: ExamParticipantTarget; onClose: () => void; restore: () => void;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [mode, setMode] = useState<'note' | 'issue' | 'resolve'>();
  const [incidentId, setIncidentId] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [code, setCode] = useState<{ code: string; expiresAt: string }>();
  const flight = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const path = 'exam-schedule/operations/participants/' + target.sessionId + '/' + target.studentId + '/incidents';
  const recoveryPath = 'exam-schedule/recovery/' + target.sessionId + '/' + target.studentId;

  useEffect(() => {
    const abort = new AbortController();
    setLoading(true);
    assessmentRequest<Snapshot>(path, 'GET', undefined, abort.signal).then(data => {
      if (!abort.signal.aborted) {
        setSnapshot(data);
        if (!data.canIssueRecovery) setCode(undefined);
        setMode(current => {
          if ((current === 'issue' && !data.canIssueRecovery) ||
              (current === 'resolve' && !data.canResolve) ||
              (current === 'note' && !data.canReport)) return undefined;
          return current;
        });
        setLoading(false);
      }
    }, (cause: Error) => {
      if (!abort.signal.aborted) {
        setError(cause.message);
        setSnapshot(undefined);
        setMode(undefined);
        setCode(undefined);
        setLoading(false);
      }
    });
    return () => abort.abort();
  }, [path, reload]);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => {
      setCode(undefined);
      setReload(value => value + 1);
    }, Math.max(0, Date.parse(code.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [code]);

  async function mutate<T>(endpoint: string, body: object, message: string, accept?: (result: T) => void) {
    if (flight.current || loading || !snapshot) return;
    flight.current = true; setBusy(true); setError(''); setNotice('');
    try {
      const result = await assessmentRequest<T>(endpoint, 'POST', body);
      accept?.(result);
      setNotice(message);
      setMode(undefined);
      setReload(value => value + 1);
      requestAnimationFrame(() => heading.current?.focus());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Perubahan belum tersimpan.');
      if (cause instanceof AssessmentRequestError && [401, 403, 404].includes(cause.status)) {
        setMode(undefined); setSnapshot(undefined); setCode(undefined);
      }
    } finally { flight.current = false; setBusy(false); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const reason = String(values.get('reason') ?? '');
    if (mode === 'note' && snapshot?.canReport)
      void mutate(path, { reason, kind: values.get('kind') }, 'Pengamatan dicatat.');
    if (mode === 'resolve' && snapshot?.canResolve)
      void mutate(path + '/' + incidentId + '/resolve', { reason }, 'Insiden ditandai ditangani.');
    if (mode === 'issue' && snapshot?.canIssueRecovery)
      void mutate<{ code: string; expiresAt: string }>(recoveryPath + '/issue', {
        reason, verified: values.get('verified') === 'on',
      }, 'Kode pemulihan dibuat.', setCode);
  }

  const readOnly = busy || loading;
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[88dvh] overflow-auto border-[var(--staff-line,#cbd5e1)] bg-[var(--staff-panel,#fff)] text-[var(--staff-text,#0f172a)]"
      onCloseAutoFocus={event => { event.preventDefault(); restore(); }}>
      <DialogTitle ref={heading} tabIndex={-1}>Detail insiden</DialogTitle>
      <DialogDescription>{target.name}</DialogDescription>
      {loading && <p role="status">Memeriksa kejadian dan kewenangan…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-amber-950 dark:bg-amber-950 dark:text-amber-100">{error}</p>}
      {!snapshot && !loading && <button type="button" className={programButton} onClick={() => { setError(''); setReload(value => value + 1); }}>Muat ulang detail</button>}
      {snapshot && <>
        <dl className="grid grid-cols-2 gap-2 text-sm">
          {['visibility_hidden', 'window_blur', 'offline'].map(type => <div key={type} className={programField}>
            <dt className={muted}>{signalLabel[type]}</dt><dd className="text-lg font-semibold">{snapshot.counts[type] ?? 0}</dd>
          </div>)}
          <div className={programField}><dt className={muted}>Cuplikan layar</dt><dd className="font-semibold">Tidak terukur</dd>
            <dd className={muted}>{snapshot.incidents.filter(item => item.kind === 'screenshot_report').length} catatan yang ditampilkan</dd></div>
        </dl>
        <p className={muted + ' text-sm'}>Sinyal browser dapat tumpang tindih. Cuplikan layar dicatat oleh petugas jika diamati.</p>
        <div className="flex flex-wrap gap-2">
          {snapshot.canReport && <button type="button" className={programButton} disabled={readOnly} onClick={() => setMode('note')}>Catat pengamatan</button>}
          {snapshot.canIssueRecovery && <button type="button" className={programPrimary} disabled={readOnly} onClick={() => setMode('issue')}>Buat kode pemulihan</button>}
          <button type="button" className={programButton} disabled={readOnly} onClick={() => {
            setError(''); setReload(value => value + 1);
          }}>Perbarui detail</button>
        </div>
        {snapshot.recovery && <p className="text-sm font-semibold">{snapshot.recovery === 'requested' ? 'Perangkat pengganti meminta verifikasi.' : 'Kode pemulihan sudah diterbitkan.'}</p>}
        {code && <section aria-label="Kode pemulihan peserta" className={programField + ' space-y-2'}>
          <p>Kode sekali pakai · berlaku hingga {formatClock(code.expiresAt)}</p>
          <strong className="block font-mono text-xl tracking-[0.2em]">{code.code}</strong>
          <button type="button" className={programButton} disabled={readOnly} onClick={() => void mutate(
            recoveryPath + '/revoke', { reason: 'Kode pemulihan dicabut oleh petugas setelah pemeriksaan.' },
            'Kode dicabut.', () => setCode(undefined))}>Cabut kode</button>
        </section>}
        {mode && <form onSubmit={submit} key={mode + incidentId} className="space-y-2">
          {mode === 'note' && <label className="grid gap-1 text-sm">Jenis pengamatan<select className={programField} name="kind">
            <option value="observation">Pengamatan petugas</option>
            <option value="screenshot_report">Cuplikan layar diamati</option>
            <option value="device_request">Eskalasi masalah perangkat</option>
          </select></label>}
          {mode === 'issue' && <label className="flex min-h-11 items-center gap-2 text-sm"><input name="verified" type="checkbox" required />
            Identitas siswa dan perangkat pengganti sudah saya verifikasi
          </label>}
          <label className="grid gap-1 text-sm">Alasan atau keterangan<textarea name="reason" className={programField} required minLength={8} maxLength={500} /></label>
          <div className="flex gap-2"><button type="button" className={programButton} onClick={() => setMode(undefined)}>Batal</button>
            <button type="submit" className={programPrimary} disabled={readOnly}>{mode === 'issue' ? 'Konfirmasi dan buat kode' : 'Simpan tindak lanjut'}</button>
          </div>
        </form>}
        <section className="space-y-2" aria-label="Riwayat pengamatan">
          <h3 className="font-semibold">Catatan petugas</h3>
          {snapshot.incidents.length ? <ul className="space-y-2">{snapshot.incidents.map(item => <li key={item.id} className={programField}>
            <p><strong>{signalLabel[item.kind] ?? item.kind}</strong> · {formatClock(item.createdAt)}</p>
            <p className="break-words">{item.reason}</p>
            {item.resolvedAt ? <p className={muted}>Ditangani · {item.decisionNote}</p> : snapshot.canResolve &&
              <button type="button" className={programButton} disabled={readOnly} onClick={() => {
                setIncidentId(item.id); setMode('resolve');
              }}>Tandai ditangani</button>}
          </li>)}</ul> : <p className={muted}>Belum ada catatan petugas.</p>}
          <h3 className="font-semibold">Sinyal browser terbaru</h3>
          {snapshot.signals.length ? <ul className="text-sm">{snapshot.signals.map(signal => <li key={signal.id}>
            {formatClock(signal.receivedAt)} · {signalLabel[signal.type] ?? signal.type}
          </li>)}</ul> : <p className={muted}>Belum ada sinyal diterima.</p>}
        </section>
      </>}
      <button type="button" className={programButton} onClick={onClose}>Tutup</button>
    </DialogContent>
  </Dialog>;
}

