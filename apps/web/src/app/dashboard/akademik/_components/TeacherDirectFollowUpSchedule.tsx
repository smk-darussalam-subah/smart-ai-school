'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { examDate, examTime } from '../../ujian/ExamScheduleList';
import { useFollowUpSlots, type FollowUpSlot as Slot } from '../../ujian/use-follow-up-slots';

const wibDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' });
const control = 'min-h-11 rounded-lg border border-[var(--staff-line)] px-3 py-2 text-sm font-semibold';
const field = control + ' w-full min-w-0 bg-[var(--staff-panel)] text-[var(--staff-text)]';
const primary = control + ' border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-60';
type Participant = { studentId: string; version: string; name: string; requiresTeacherConfirmation?: boolean };
type Review = { version: string; room: Omit<Slot, 'agenda' | 'id'> & { id: string | null; distributed: number; latestEntryAt: string; ownWindow?: boolean };
  hasConflict: boolean; overCapacity: boolean; continuation: { studentId: string; savedCount: number; remainingCount: number }[] };
const cohort = (grade: number) => ({ 10: 'X', 11: 'XI', 12: 'XII' }[grade] ?? String(grade));
const format = (value: string) => examTime.format(new Date(value));

export default function TeacherDirectFollowUpSchedule({ sessionId, choice, packageId, participants, confirmed, onBusy, onPublished, onReload }: {
  sessionId: string; choice: 'absence' | 'continuation' | 'improvement'; packageId?: string; participants: Participant[];
  confirmed?: boolean; onBusy: (busy: boolean) => void; onPublished: () => void; onReload: () => void;
}) {
  const endpoint = '/api/backend/exam-schedule/' + sessionId + '/teacher-follow-ups/direct';
  const [day, setDay] = useState(() => wibDay.format(new Date()));
  const [slotId, setSlotId] = useState('');
  const [ownTime, setOwnTime] = useState(false);
  const [startsAt, setStartsAt] = useState('');
  const [room, setRoom] = useState('');
  const [busy, setBusy] = useState<'review' | 'publish'>();
  const [reviewed, setReviewed] = useState<{ key: string; review: Review; requestId: string }>();
  const [staleVersions, setStaleVersions] = useState<ReadonlyMap<string, string>>();
  const [message, setMessage] = useState('');
  const [denied, setDenied] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [confirmedUnstartedKey, setConfirmedUnstartedKey] = useState<string>();
  const [confirmationNote, setConfirmationNote] = useState({ key: '', text: '' });
  const flight = useRef(false);
  const mounted = useRef(true);
  const heading = useRef<HTMLHeadingElement>(null);

  const slotPage = useFollowUpSlots(endpoint, day, undefined, !denied && !ownTime);
  const { slots } = slotPage;
  const slot = slots.find(row => row.id === slotId);
  const needsEvidenceReload = participants.some(({ studentId, version }) => staleVersions?.get(studentId) === version);
  const toConfirm = choice === 'absence' ? participants.filter(person => person.requiresTeacherConfirmation) : [];
  const confirmationKey = JSON.stringify(toConfirm.map(({ studentId, version }) => [studentId, version]));
  const confirmedUnstarted = toConfirm.length > 0 && confirmedUnstartedKey === confirmationKey;
  const note = confirmationNote.key === confirmationKey ? confirmationNote.text : '';
  const plan = { choice, participants: participants.map(({ studentId, version }) => ({ studentId, version })),
    ...(ownTime ? { ownWindow: { opensAt: day + 'T' + startsAt + ':00+07:00', ...(room.trim() && { room: room.trim() }) } } : { slotId }),
    ...(choice === 'continuation' ? { confirmed } : { packageId }),
    ...(confirmedUnstarted && { teacherConfirmedUnstarted: true, ...(note.trim() && { note: note.trim() }) }),
  };
  const key = JSON.stringify(plan);
  const current = reviewed?.key === key ? reviewed : undefined;
  const canReview = Boolean((ownTime ? day && startsAt : slot) && participants.length && participants.length <= 50
    && (choice === 'continuation' ? confirmed : packageId && (!toConfirm.length || confirmedUnstarted)));
  const review = current?.review;
  const blocked = review?.hasConflict || review?.overCapacity;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!slotPage.reloadChanged) return;
    setSlotId('');
    setReviewed(undefined);
    setMessage('');
  }, [slotPage.reloadChanged]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (flight.current || !canReview || denied || slotPage.denied || blocked || needsEvidenceReload) return;
    const publish = current !== undefined;
    let keepIntent = false;
    flight.current = true;
    setBusy(publish ? 'publish' : 'review');
    onBusy(true);
    setMessage('');
    try {
      const response = await fetch(endpoint + (publish ? '' : '/preview'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(publish ? { plan, version: current.review.version, requestId: current.requestId } : plan),
      });
      if (!mounted.current) return;
      if (response.redirected || response.status === 401 || response.status === 403 || response.status === 404) {
        setDenied(true);
        setReviewed(undefined);
        return;
      }
      if (!response.ok) {
        const body = await response.json().catch(() => null) as { message?: string } | null;
        if (response.status < 500) {
          setUncertain(false);
          setReviewed(undefined);
          if (response.status === 409 && (choice !== 'absence' || confirmedUnstarted)) {
            setStaleVersions(new Map(participants.map(({ studentId, version }) => [studentId, version])));
            keepIntent = true;
          }
          setMessage(typeof body?.message === 'string' ? body.message : 'Rencana berubah. Periksa kembali peserta dan slot.');
          return;
        }
        throw new Error();
      }
      if (publish) onPublished();
      else {
        const fresh: Review = await response.json();
        if (!mounted.current) return;
        setReviewed({ key, review: fresh, requestId: crypto.randomUUID() });
        requestAnimationFrame(() => heading.current?.focus());
      }
    } catch {
      if (!mounted.current) return;
      keepIntent = publish;
      setUncertain(publish);
      setMessage(publish ? 'Penerbitan belum terkonfirmasi. Periksa status permintaan yang sama sebelum mengubah jadwal.'
        : 'Rencana belum dapat diperiksa. Coba lagi.');
    } finally {
      flight.current = false;
      onBusy(keepIntent);
      if (mounted.current) setBusy(undefined);
    }
  }

  if (denied || slotPage.denied) return <p role="alert" className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-100">
    Akses ke jadwal ini berubah. Muat ulang daftar ujian untuk memeriksa penugasan.
    <button type="button" className={control + ' mt-2 block'} onClick={onReload}>Muat ulang daftar ujian</button>
  </p>;

  return <form onSubmit={submit} className="space-y-3 rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)] p-4">
    <div>
      <h4 ref={heading} tabIndex={-1} className="font-bold">{review ? 'Periksa jadwal akhir' : 'Pilih slot ujian'}</h4>
      <p className="text-sm text-[var(--staff-muted)]">Siswa dapat mulai pada jam buka setelah jadwal diterbitkan.</p>
    </div>
    {toConfirm.length > 0 && <fieldset disabled={Boolean(busy) || uncertain}
      className="rounded-lg border border-[var(--staff-line)] px-3 pb-2 text-sm">
      <legend className="px-1 font-semibold">Konfirmasi riwayat ujian</legend>
      <p>{toConfirm.length === 1 ? toConfirm[0]?.name : toConfirm.length + ' peserta'} belum mulai, belum mengirim, dan belum memiliki nilai resmi.</p>
      {toConfirm.length > 1 && <details>
        <summary className="flex min-h-11 cursor-pointer items-center">Lihat nama peserta</summary>
        <ul className="space-y-1 pb-2">{toConfirm.map(person => <li key={person.studentId}>{person.name}</li>)}</ul>
      </details>}
      <label className="flex min-h-11 cursor-pointer items-center gap-2 font-semibold">
        <input type="checkbox" checked={confirmedUnstarted} onChange={event => {
          setConfirmedUnstartedKey(event.target.checked ? confirmationKey : undefined);
          setReviewed(undefined);
        }} />
        Saya sudah memeriksa riwayat ujian peserta.
      </label>
      <details>
        <summary className="min-h-11 cursor-pointer py-3">Tambahkan catatan</summary>
        <textarea aria-label="Catatan konfirmasi Guru" className={field} maxLength={500} value={note}
          onChange={event => setConfirmationNote({ key: confirmationKey, text: event.target.value })} />
      </details>
    </fieldset>}
    <fieldset disabled={Boolean(busy) || uncertain || needsEvidenceReload} className="grid gap-3 sm:grid-cols-2">
      <label className="col-span-2 flex min-h-11 items-center gap-2 text-sm font-semibold">
        <input type="checkbox" checked={ownTime} onChange={event => {
          setOwnTime(event.target.checked); setReviewed(undefined); setMessage('');
        }} /> Tentukan jadwal sendiri
      </label>
      <label className="grid gap-1 text-sm font-semibold">Tanggal (WIB)
        <input type="date" className={field} value={day} onChange={event => {
          slotPage.reset(); setDay(event.target.value); setSlotId(''); setReviewed(undefined); setMessage('');
        }} />
      </label>
      {ownTime ? <>
        <label className="grid gap-1 text-sm font-semibold">Jam buka (WIB)
          <input type="time" className={field} value={startsAt} onChange={event => {
            setStartsAt(event.target.value); setReviewed(undefined);
          }} />
        </label>
        <label className="col-span-2 grid gap-1 text-sm font-semibold">Ruang (kosong untuk memakai ruang asal)
          <input className={field} maxLength={80} value={room} onChange={event => {
            setRoom(event.target.value); setReviewed(undefined);
          }} />
        </label>
      </> : <label className="grid gap-1 text-sm font-semibold">Ruang dan waktu
        <select className={field} value={slotId} disabled={!slots.length} onChange={event => {
          setSlotId(event.target.value); setReviewed(undefined); setMessage('');
        }}>
          <option value="">Pilih slot</option>
          {slots.map(row => <option key={row.id} value={row.id}>{row.room} · {format(row.opensAt)}–{format(row.closesAt)} WIB</option>)}
        </select>
      </label>}
    </fieldset>
    {slotPage.loading && <p role="status" className="text-sm">Memuat slot ujian…</p>}
    {slotPage.reloadChanged && !slotPage.loading && !slotPage.error && <p role="status" className="text-sm">
      Daftar slot diperbarui. Pilih kembali ruang dan waktu.
    </p>}
    {slotPage.error && !slotPage.loading && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm">{slotPage.error}</p>
      <button type="button" className={control} onClick={slotPage.retry}>Coba lagi</button>
    </div>}
    {slotPage.next && !slotPage.error && <button type="button" className={control}
      disabled={slotPage.loading || Boolean(busy) || uncertain} onClick={slotPage.loadMore}>Muat slot lain</button>}
    {!ownTime && day && !slotPage.loading && !slotPage.error && !slots.length && <p role="status" className="text-sm">
      Belum ada slot pada tanggal ini. Pilih Tentukan jadwal sendiri atau ubah tanggal.
    </p>}
    {ownTime && review?.room.ownWindow && <p className="text-sm">{review.room.room} · {format(review.room.opensAt)}–{format(review.room.closesAt)} WIB · Guru pengampu</p>}
    {!ownTime && slot && <dl className="grid gap-3 rounded-lg border border-[var(--staff-line)] p-3 text-sm sm:grid-cols-2">
      <div><dt>Ruang</dt><dd className="break-words font-semibold">{slot.room}</dd></div>
      <div><dt>Jam ujian</dt><dd className="font-semibold">{examDate.format(new Date(slot.opensAt))} · {format(slot.opensAt)}–{format(slot.closesAt)} WIB</dd></div>
      <div><dt>Agenda</dt><dd className="break-words font-semibold">{slot.agenda.title}</dd></div>
      <div><dt>Pengawas ruang</dt><dd className="break-words font-semibold">{slot.supervisor}</dd></div>
      <div><dt>Proktor angkatan</dt><dd className="font-semibold">{slot.proctorGrades.map(cohort).join(', ')}</dd></div>
      <div><dt>Kapasitas</dt><dd className="font-semibold">{review ? review.room.distributed + ' / ' : ''}{slot.capacity} kursi</dd></div>
      {review && <div><dt>Batas masuk</dt><dd className="font-semibold">{examDate.format(new Date(review.room.latestEntryAt))} · {format(review.room.latestEntryAt)} WIB</dd></div>}
    </dl>}
    {review && <details className="rounded-lg border border-[var(--staff-line)]">
      <summary className="min-h-11 cursor-pointer px-3 py-3 text-sm font-semibold">{participants.length} peserta</summary>
      <ul className="space-y-1 px-3 pb-3 text-sm">{participants.map(person => {
        const progress = review.continuation.find(row => row.studentId === person.studentId);
        return <li key={person.studentId} className="break-words">{person.name}
          {progress && <span className="block text-[var(--staff-muted)]">{progress.savedCount} terkunci · {progress.remainingCount} soal tersisa</span>}
        </li>;
      })}</ul>
    </details>}
    {blocked && <p role="alert" className="text-sm font-semibold text-amber-900 dark:text-amber-200">
      {review?.hasConflict ? 'Sebagian peserta memiliki jadwal yang beririsan. Pilih slot lain.' : 'Kapasitas ruang terlampaui. Pilih slot lain.'}
    </p>}
    {message && <p role="alert" className="text-sm">{message}</p>}
    <div className="flex flex-wrap gap-2">
      {needsEvidenceReload && <button type="button" className={control} onClick={onReload}>
        {choice === 'continuation' ? 'Muat ulang bukti gangguan' : 'Muat ulang riwayat ujian'}
      </button>}
      <button type="submit" className={primary} disabled={!canReview || Boolean(busy) || Boolean(blocked) || needsEvidenceReload}>
        {busy === 'publish' ? 'Menerbitkan…' : busy === 'review' ? 'Memeriksa…'
          : uncertain && current ? 'Periksa status penerbitan' : current ? 'Terbitkan jadwal' : 'Periksa jadwal'}
      </button>
    </div>
  </form>;
}
