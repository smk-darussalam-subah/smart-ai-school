'use client';

import { useEffect, useId, useRef, useState } from 'react';
import QuestionContent from '@/components/learning/QuestionContent';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { fetchQuestions, rescheduleRemedialParticipant, type RemedialScheduleWindow } from '../actions';

export interface RemedialRescheduleTarget {
  sessionId: string;
  participantId: string;
  name: string;
  durationMinutes: number;
}

type Question = { id: string; body: string };
const remedialDateTime = new Intl.DateTimeFormat('id-ID', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta',
});

export default function RemedialRescheduleDialog({
  target, subject, toWibIso, onClose, onSaved, onDenied, returnFocus,
}: {
  target: RemedialRescheduleTarget;
  subject: string;
  toWibIso: (value: string) => string | undefined;
  onClose: (refresh?: boolean) => void;
  onSaved: (message: string) => void;
  onDenied: () => void;
  returnFocus: () => void;
}) {
  const id = useId();
  const [opensAt, setOpensAt] = useState('');
  const [dueAt, setDueAt] = useState('');
  const [duration, setDuration] = useState(String(target.durationMinutes));
  const [custom, setCustom] = useState(false);
  const [questionIds, setQuestionIds] = useState<string[]>([]);
  const [bank, setBank] = useState<{ rows: Question[]; total: number }>();
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [bankRetry, setBankRetry] = useState(0);
  const [bankError, setBankError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const [conflict, setConflict] = useState<RemedialScheduleWindow>();
  const conflictSummary = useRef<HTMLElement>(null);
  const savingRef = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (conflict) conflictSummary.current?.focus();
  }, [conflict]);

  useEffect(() => {
    if (!custom || conflict) return;
    let current = true;
    const timer = window.setTimeout(async () => {
      try {
        const result = await fetchQuestions(subject, { search: search.trim() || undefined, page, limit: 20 });
        if (!current) return;
        if (!result.success) {
          setBankError(true);
          return;
        }
        const data = result.data as { data: Question[]; total: number };
        setBank({ rows: data.data, total: data.total });
      } catch {
        if (current) setBankError(true);
      }
    }, search ? 250 : 0);
    return () => { current = false; window.clearTimeout(timer); };
  }, [custom, search, page, bankRetry, subject, conflict]);

  async function submit() {
    if (savingRef.current || conflict) return;
    const opening = toWibIso(opensAt);
    const deadline = toWibIso(dueAt);
    const minutes = Number(duration);
    if (!opening || !deadline || !Number.isInteger(minutes) || minutes < 1 || minutes > 300 ||
      (!uncertain && (Date.parse(opening) <= Date.now() || Date.parse(deadline) - Date.parse(opening) < minutes * 60_000))) {
      setError('Isi waktu buka di masa depan dan waktu tutup yang mencakup durasi pengerjaan.');
      return;
    }
    if (custom && !questionIds.length) {
      setError('Pilih minimal satu soal dari Bank Soal.');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError('');
    try {
      const result = await rescheduleRemedialParticipant(target.sessionId, target.participantId, {
        opensAt: opening, dueAt: deadline, durationMinutes: minutes,
        ...(custom ? { questionSelections: questionIds.map((questionId, order) => ({ questionId, order, points: 10 })) } : {}),
      });
      if (!mounted.current) return;
      if (result.success && result.data) {
        onSaved(result.data.alreadyScheduled
          ? 'Jadwal pengganti sudah tercatat. Lihat statusnya di Daftar remedial.'
          : 'Jadwal pengganti tersimpan untuk siswa ini.');
        return;
      }
      if (result.httpStatus === 401 || result.httpStatus === 403) {
        onDenied();
        return;
      }
      if (result.httpStatus === 409 && result.remedialSchedule) {
        setConflict(result.remedialSchedule);
        return;
      }
      const unknown = !result.httpStatus || result.httpStatus >= 500;
      setUncertain(unknown);
      setError(unknown ? 'Jadwal mungkin sudah tersimpan. Coba lagi dengan isian yang sama.' :
        result.error ?? 'Jadwal belum dapat disimpan. Periksa isian dan status siswa.');
    } catch {
      if (mounted.current) {
        setUncertain(true);
        setError('Jadwal mungkin sudah tersimpan. Coba lagi dengan isian yang sama.');
      }
    } finally {
      savingRef.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  function resetBank() {
    setBank(undefined);
    setBankError(false);
  }

  function close() {
    onClose(Boolean(conflict));
  }

  return <Dialog open onOpenChange={open => { if (!open && !savingRef.current) close(); }}>
    <DialogContent closeDisabled={saving} onInteractOutside={event => event.preventDefault()}
      onCloseAutoFocus={event => { event.preventDefault(); returnFocus(); }}
      className="flex max-h-[85dvh] w-[calc(100%-1.5rem)] max-w-lg flex-col gap-0 overflow-hidden p-0">
      <header className="space-y-2 border-b px-4 py-4 pr-12">
        <DialogTitle>Jadwalkan ulang remedial</DialogTitle>
        <DialogDescription className="break-words"><strong>{target.name}</strong> · {subject}</DialogDescription>
      </header>
      {conflict ? <>
        <div className="min-h-0 overflow-y-auto px-4 py-4">
          <section ref={conflictSummary} tabIndex={-1} role="alert" aria-labelledby={id + '-conflict'}
            className="space-y-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-950 focus-visible:outline focus-visible:outline-2 focus-visible:outline-amber-700 dark:bg-amber-950 dark:text-amber-100 dark:focus-visible:outline-amber-300">
            <h3 id={id + '-conflict'} className="font-semibold">Siswa sudah punya jadwal pengganti</h3>
            <p>Gunakan jadwal yang sudah tersimpan berikut.</p>
            <dl className="space-y-2">
              <div><dt>Waktu buka</dt><dd className="font-semibold">{remedialDateTime.format(new Date(conflict.opensAt))} WIB</dd></div>
              <div><dt>Waktu tutup</dt><dd className="font-semibold">{remedialDateTime.format(new Date(conflict.dueAt))} WIB</dd></div>
              <div><dt>Durasi pengerjaan</dt><dd className="font-semibold">{conflict.durationMinutes} menit</dd></div>
            </dl>
          </section>
        </div>
        <footer className="flex shrink-0 justify-end border-t p-4">
          <Button type="button" className="min-h-11" onClick={close}>Tutup</Button>
        </footer>
      </> : <form className="flex min-h-0 flex-col" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <div className="space-y-4 overflow-y-auto overscroll-contain px-4 py-4">
          <p className="text-sm text-muted-foreground">Jadwal ini hanya untuk siswa yang dipilih. Nilai asal dan kiriman peserta lain tetap tersimpan.</p>
          {error && <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900">{error}</p>}
          <fieldset disabled={saving || uncertain} className="space-y-3">
            <legend className="text-sm font-semibold">Jadwal pengganti</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              <label htmlFor={id + '-open'} className="space-y-1 text-sm font-medium">Waktu buka (WIB)
                <Input id={id + '-open'} className="min-h-11" type="datetime-local" value={opensAt} required onChange={e => setOpensAt(e.target.value)} />
              </label>
              <label htmlFor={id + '-due'} className="space-y-1 text-sm font-medium">Waktu tutup (WIB)
                <Input id={id + '-due'} className="min-h-11" type="datetime-local" value={dueAt} required onChange={e => setDueAt(e.target.value)} />
              </label>
            </div>
            <label htmlFor={id + '-duration'} className="block space-y-1 text-sm font-medium">Durasi pengerjaan (menit)
              <Input id={id + '-duration'} className="min-h-11 w-28" type="number" min={1} max={300}
                value={duration} required onChange={e => setDuration(e.target.value)} />
            </label>
          </fieldset>
          <fieldset disabled={saving || uncertain} className="space-y-2">
            <legend className="text-sm font-semibold">Soal remedial</legend>
            <label className="flex min-h-11 items-center gap-2 rounded-lg border px-3 text-sm">
              <input type="radio" name={id + '-questions'} checked={!custom} onChange={() => setCustom(false)} />
              Gunakan soal dari sesi asal
            </label>
            <label className="flex min-h-11 items-center gap-2 rounded-lg border px-3 text-sm">
              <input type="radio" name={id + '-questions'} checked={custom} onChange={() => { resetBank(); setCustom(true); }} />
              Pilih dari Bank Soal
            </label>
            {custom && <div className="space-y-2 rounded-lg border p-3">
              <Input aria-label="Cari soal" className="min-h-11" placeholder="Cari soal" value={search}
                onChange={e => { resetBank(); setPage(1); setSearch(e.target.value); }} />
              <p role="status" className="text-sm text-muted-foreground">{questionIds.length} soal dipilih</p>
              {bankError ? <Button type="button" variant="outline" className="min-h-11"
                onClick={() => { resetBank(); setBankRetry(value => value + 1); }}>Muat ulang Bank Soal</Button>
                : !bank ? <p role="status" className="text-sm">Memuat Bank Soal…</p>
                : bank.rows.length === 0 ? <p className="text-sm">Soal belum ditemukan.</p>
                : <div className="divide-y">{bank.rows.map(question => <label key={question.id}
                  className="flex min-h-11 items-start gap-2 py-2 text-sm">
                  <input className="mt-1" type="checkbox" checked={questionIds.includes(question.id)}
                    disabled={questionIds.length >= 100 && !questionIds.includes(question.id)}
                    onChange={e => setQuestionIds(e.target.checked
                      ? [...questionIds, question.id] : questionIds.filter(questionId => questionId !== question.id))} />
                  <span className="min-w-0 break-words"><QuestionContent body={question.body} /></span>
                </label>)}</div>}
              {bank && (page > 1 || page * 20 < bank.total) && <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" className="min-h-11" disabled={page === 1}
                  onClick={() => { resetBank(); setPage(page - 1); }}>Sebelumnya</Button>
                <Button type="button" variant="outline" className="min-h-11" disabled={page * 20 >= bank.total}
                  onClick={() => { resetBank(); setPage(page + 1); }}>Selanjutnya</Button>
              </div>}
            </div>}
          </fieldset>
        </div>
        <footer className="flex flex-wrap justify-end gap-2 border-t p-4">
          <Button type="button" variant="outline" className="min-h-11" disabled={saving} onClick={close}>Tutup</Button>
          <Button type="submit" className="min-h-11" disabled={saving || (custom && !questionIds.length)}>
            {saving ? 'Menyimpan…' : uncertain ? 'Coba lagi' : 'Simpan jadwal pengganti'}
          </Button>
        </footer>
      </form>}
    </DialogContent>
  </Dialog>;
}
