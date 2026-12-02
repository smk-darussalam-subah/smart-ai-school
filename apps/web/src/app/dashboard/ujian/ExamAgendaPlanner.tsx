'use client';

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AssessmentRequestError, assessmentRequest, programButton, programField, programPanel, programPrimary } from './assessment-program-client';
import { ExamPlanningDraftPicker, type PlanningDraft } from './ExamPlanningDraftPicker';
import { ExamPlanningPackagePicker } from './ExamPlanningPackagePicker';
import { RoomPlacementFields, StaffSelect, type ExamRoomAssignment, type StaffOption } from './ExamOperationsPanel';
import { ExamRoomWorkbook, type RoomWorkbookReview } from './ExamRoomWorkbook';
import { ExamRoomPatternPicker, ExamRoomPatternSave, examRoomPatternsPath,
  type AppliedPattern, type PatternSelection, type PrintLabel, type SavePatternFields } from './ExamRoomPatterns';

type Package = { packageId: string; title: string; version: number };
type DraftRow = { draft: PlanningDraft; packageId: string; suggested?: Package; assignments: ExamRoomAssignment[] | null;
  workbook?: { revision: string; assignments: ExamRoomAssignment[] } };
type Room = { id: string; room: string; capacity: number; supervisor?: StaffOption };
type Proctor = { person?: StaffOption; canTransfer: boolean };
type Grade = 10 | 11 | 12;
type PackageCheck = { sessionId: string; status: 'exact' | 'reordered' | 'different' | 'unavailable';
  package?: { title: string; version: number; count: number } };
type Review = {
  version: string; participantCount: number; roomCount: number; packages: PackageCheck[];
  conflicts: { agendaId: string; grade: number; userId: string; title: string; from: string; through: string; count: number; removable: boolean }[];
};
type DraftPayload = {
  intentId: string;
  agenda: { title: string; academicYear: string; semester: number; opensAt: string; closesAt: string };
  latestEntryAt: string;
  pattern?: { id: string; revision: number };
  printLabels?: PrintLabel[];
  proctors: { grade: Grade; userId: string; canTransfer: boolean }[];
  rooms: { id: string; room: string; capacity: number; supervisorId: string }[];
  sessions: { id: string; packageId: string; roomAssignments: ExamRoomAssignment[] }[];
};
type SavePayload = DraftPayload & { version: string; reason?: string };

const endpoint = 'exam-schedule/operations/agenda-drafts';
const gradeNames: Record<number, string> = { 10: 'X', 11: 'XI', 12: 'XII' };
const text = 'text-sm text-[var(--staff-muted,#475569)]';
const border = 'border-[var(--staff-line,#cbd5e1)]';
const timeWib = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' });
const dateWib = (value: string) => timeWib.format(new Date(value)) + ' WIB';
const localWibFormat = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const localWib = (value: string) => localWibFormat.format(new Date(value)).replace(' ', 'T');
const iso = (value: string) => value ? value + ':00+07:00' : '';
const packageLabels: Record<PackageCheck['status'], string> = {
  exact: 'Paket cocok', reordered: 'Isi sama, urutan berbeda', different: 'Isi atau bobot berbeda', unavailable: 'Paket tidak tersedia',
};

function DraftSettings({ row, slots, change, onDenied }: {
  row: DraftRow; slots: { id: string; room: string; opensAt: string; closesAt: string }[];
  change: (id: string, patch: Partial<DraftRow>) => void; onDenied: () => void;
}) {
  const id = row.draft.id;
  const packageChange = useCallback((packageId: string) => change(id, { packageId, suggested: undefined }), [change, id]);
  const apply = useCallback((assignments: ExamRoomAssignment[] | null) => change(id, { assignments }), [change, id]);
  return <div className="space-y-3 pt-2">
    <ExamPlanningPackagePicker sessionId={id} value={row.packageId} onChange={packageChange}
      disabled={false} control={programField} onDenied={onDenied} defaultOption={row.suggested} />
    {slots.length ? <RoomPlacementFields key={row.workbook?.revision} sessionId={id} slots={slots} makeup={null}
      initialAssignments={row.workbook?.assignments} onChange={apply} onDenied={onDenied} />
      : <p className={text}>Isi waktu dan tambahkan ruang untuk menempatkan peserta.</p>}
  </div>;
}

export function ExamAgendaPlanner({ day, onSaved, onDenied, initialDraft }: {
  day: string;
  onSaved: (drafts: number, date: string, agendaId: string) => void;
  onDenied: () => void;
  initialDraft?: PlanningDraft;
}) {
  const [rows, setRows] = useState<DraftRow[]>(() => initialDraft && initialDraft.class && gradeNames[initialDraft.class.grade]
    ? [{ draft: initialDraft, packageId: '', assignments: null }] : []);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [rooms, setRooms] = useState<Room[]>([]);
  const [people, setPeople] = useState<Partial<Record<Grade, Proctor>>>({});
  const [pattern, setPattern] = useState<PatternSelection>();
  const [printLabels, setPrintLabels] = useState(new Map<string, PrintLabel & { slotId: string }>());
  const [assignmentVersion, setAssignmentVersion] = useState('');
  const timeFieldId = useId();
  const [title, setTitle] = useState(initialDraft?.teachingAssignment?.subject ?? '');
  const [opens, setOpens] = useState(day + 'T07:30');
  const [entry, setEntry] = useState('');
  const [closes, setCloses] = useState(day + 'T09:30');
  const [review, setReview] = useState<{ input: DraftPayload; result: Review }>();
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState<SavePayload>();
  const [canRetryPreview, setCanRetryPreview] = useState(false);
  const pending = useRef(false);
  const active = useRef(true);
  const intent = useRef('');
  const summary = useRef<HTMLDivElement>(null);
  const assignmentsHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);

  const grades = ([10, 11, 12] as const).filter(grade => rows.some(({ draft }) => draft.class?.grade === grade));
  const first = rows[0]?.draft;
  const slots = useMemo(() => opens && closes && opens < closes
    ? rooms.filter(({ room }) => room.trim()).map(({ id, room }) => ({ id, room, opensAt: iso(opens), closesAt: iso(closes) }))
    : [], [closes, opens, rooms]);
  const seats = new Map<string, number>();
  for (const row of rows) for (const assignment of row.assignments ?? []) {
    seats.set(assignment.slotId, (seats.get(assignment.slotId) ?? 0) + assignment.studentIds.length);
  }
  const total = [...seats.values()].reduce((sum, count) => sum + count, 0);

  const changed = useCallback(() => {
    setReview(undefined); setError(''); setCanRetryPreview(false); setNotice('');
  }, []);
  const changeDraft = useCallback((id: string, patch: Partial<DraftRow>) => {
    setRows(previous => previous.map(row => row.draft.id === id ? { ...row, ...patch } : row));
    changed();
  }, [changed]);
  const deny = useCallback(() => {
    active.current = false;
    onDenied();
  }, [onDenied]);

  function addDraft(draft?: PlanningDraft) {
    if (!draft || rows.length >= 15 || !draft.class || !gradeNames[draft.class.grade] ||
      rows.some(row => row.draft.classId === draft.classId) ||
      (first && (draft.academicYear !== first.academicYear || draft.semester !== first.semester))) return;
    setRows(previous => [...previous, { draft, packageId: '', assignments: null }]);
    changed();
  }
  function changeRoom(id: string, patch: Partial<Room>) {
    setRooms(previous => previous.map(room => room.id === id ? { ...room, ...patch } : room));
    changed();
  }
  function changeProctor(grade: Grade, patch: Partial<Proctor>) {
    setPeople(previous => ({ ...previous, [grade]: { canTransfer: false, ...previous[grade], ...patch } }));
    changed();
  }

  function applyWorkbook(workbook: RoomWorkbookReview) {
    const revision = crypto.randomUUID();
    const byName = new Map(rooms.map((room) => [room.room.trim().toLocaleUpperCase('id-ID'), room]));
    const imported = workbook.rooms.map(({ code, name, capacity }) => {
      const prior = byName.get(name.toLocaleUpperCase('id-ID'));
      return { code, id: prior?.id ?? crypto.randomUUID(), room: name, capacity, supervisor: prior?.supervisor };
    });
    const slotByCode = new Map(imported.map(({ code, id }) => [code, id]));
    const bySession = new Map<string, Map<string, string[]>>();
    const labels = new Map<string, PrintLabel & { slotId: string }>();
    for (const { sessionId, room, studentId, number, seat } of workbook.placements) {
      const slotId = slotByCode.get(room);
      if (!slotId) continue;
      labels.set(studentId, { studentId, slotId, number, ...(seat && { seat }) });
      const group = bySession.get(sessionId) ?? new Map<string, string[]>();
      const students = group.get(slotId) ?? [];
      students.push(studentId);
      group.set(slotId, students);
      bySession.set(sessionId, group);
    }
    setPrintLabels(labels);
    setRooms(imported.map(({ id, room, capacity, supervisor }) => ({ id, room, capacity, supervisor })));
    setPattern(undefined);
    setRows(previous => previous.map(row => {
      const assignments = Array.from(bySession.get(row.draft.id) ?? [], ([slotId, studentIds]) => ({ slotId, studentIds }));
      return { ...row, assignments, workbook: { revision, assignments } };
    }));
    changed();
  }

  function applyPattern(ref: { id: string; revision: number }, targetDay: string) {
    void run(async () => {
      const next = await assessmentRequest<AppliedPattern>(examRoomPatternsPath + '/' + ref.id + '/apply', 'POST', {
        revision: ref.revision, day: targetDay, sessionIds: rows.map(({ draft }) => draft.id),
      });
      if (!active.current) return;
      const revision = crypto.randomUUID();
      const bySession = new Map(next.sessions.map(row => [row.sessionId, row]));
      const slotByStudent = new Map(next.sessions.flatMap(({ roomAssignments }) => roomAssignments.flatMap(({ slotId, studentIds }) =>
        studentIds.map(studentId => [studentId, slotId] as const))));
      setPrintLabels(new Map(next.printLabels.flatMap(label => {
        const slotId = slotByStudent.get(label.studentId);
        return slotId ? [[label.studentId, { ...label, slotId }] as const] : [];
      })));
      setPattern({ id: next.id, name: next.name, revision: next.revision, startsOn: next.startsOn,
        endsOn: next.endsOn, classCount: next.classCount });
      setOpens(localWib(next.opensAt)); setEntry(localWib(next.latestEntryAt)); setCloses(localWib(next.closesAt));
      setRooms(next.rooms.map(({ supervisor, ...room }) => ({ ...room, supervisor: supervisor ?? undefined })));
      setPeople(Object.fromEntries(next.proctors.map(({ grade, person, canTransfer }) =>
        [grade, { person: person ?? undefined, canTransfer }])));
      setRows(previous => previous.map(row => {
        const placement = bySession.get(row.draft.id);
        const assignments = placement?.roomAssignments ?? [];
        return { ...row, assignments: placement && !placement.unplaced && assignments.length ? assignments : null,
          workbook: { revision, assignments } };
      }));
      setAssignmentVersion(revision);
      setReason(''); changed();
      const missingStudents = next.sessions.filter(row => row.unplaced).map(row => row.className + ' (' + row.unplaced + ')');
      const missingStaff = next.rooms.filter(row => !row.supervisor).length + grades.length -
        next.proctors.filter(row => row.person).length;
      setNotice(missingStudents.length || missingStaff
        ? 'Pola terisi sebagian. Lengkapi ' + [missingStudents.length && 'peserta ' + missingStudents.join(', '),
          missingStaff && missingStaff + ' penugasan petugas'].filter(Boolean).join(' dan ') + '.'
        : 'Pola diterapkan. Periksa rencana sebelum menyimpan draf.');
      requestAnimationFrame(() => assignmentsHeading.current?.focus());
    }, () => { requestAnimationFrame(() => summary.current?.focus()); });
  }

  async function run(work: () => Promise<void>, failed?: (cause: unknown) => void) {
    if (pending.current || !active.current) return;
    pending.current = true;
    setBusy(true); setError(''); setNotice('');
    try {
      await work();
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof AssessmentRequestError && [401, 403].includes(cause.status)) {
        deny(); return;
      }
      setError(cause instanceof Error ? cause.message : 'Permintaan belum berhasil.');
      failed?.(cause);
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  function suggest() {
    const sessionIds = rows.filter(({ packageId }) => !packageId).map(({ draft }) => draft.id);
    if (!sessionIds.length) return;
    void run(async () => {
      const matches = await assessmentRequest<({ sessionId: string } & Package)[]>(endpoint + '/package-suggestions', 'POST', { sessionIds });
      if (!active.current) return;
      const byId = new Map(matches.map(({ sessionId, ...pkg }) => [sessionId, pkg]));
      changed();
      setRows(previous => previous.map(row => {
        const match = byId.get(row.draft.id);
        return !row.packageId && match ? { ...row, packageId: match.packageId, suggested: match } : row;
      }));
      setNotice(matches.length ? 'Paket cocok diisi untuk ' + matches.length + ' rombel.' : 'Buka rincian rombel untuk memilih paket.');
    });
  }

  function makePayload(): DraftPayload | undefined {
    if (!first || title.trim().length < 2 || !opens || !closes || opens >= closes ||
        (entry && (entry < opens || entry > closes)) || new Date(iso(closes)).getTime() - new Date(iso(opens)).getTime() > 43_200_000 ||
        !rooms.length || rooms.some(room => !room.room.trim() || !Number.isInteger(room.capacity) ||
          room.capacity < 1 || room.capacity > 500 || !room.supervisor || (seats.get(room.id) ?? 0) > room.capacity) ||
        grades.some(grade => !people[grade]?.person) ||
        rows.some(({ packageId, assignments }) => !packageId || !assignments ||
          assignments.some(({ slotId }) => !rooms.some(({ id }) => id === slotId)))) return;
    if (rooms.some(({ id }) => !seats.has(id)) || total > 500) return;
    if (new Set(grades.map(grade => people[grade]?.person?.id)).size !== grades.length ||
        new Set(rooms.map(room => room.supervisor?.id)).size !== rooms.length) return;
    intent.current ||= crypto.randomUUID();
    const printable = rows.flatMap(({ assignments }) => (assignments ?? []).flatMap(({ slotId, studentIds }) =>
      studentIds.flatMap(studentId => {
        const label = printLabels.get(studentId);
        const seat = label?.slotId === slotId ? label.seat : undefined;
        return label?.number || seat ? [{ studentId, number: label?.number, seat }] : [];
      })));
    return { intentId: intent.current,
      agenda: { title: title.trim(), academicYear: first.academicYear, semester: first.semester,
        opensAt: iso(opens), closesAt: iso(closes) },
      latestEntryAt: iso(entry || closes),
      ...(pattern && { pattern: { id: pattern.id, revision: pattern.revision } }),
      ...(printable.length && { printLabels: printable }),
      rooms: rooms.flatMap(({ supervisor, ...room }) => supervisor ? [{ ...room, room: room.room.trim(), supervisorId: supervisor.id }] : []),
      proctors: grades.flatMap(grade => {
        const mandate = people[grade];
        return mandate?.person ? [{ grade, userId: mandate.person.id, canTransfer: mandate.canTransfer }] : [];
      }),
      sessions: rows.flatMap(({ draft, packageId, assignments }) => assignments ?
        [{ id: draft.id, packageId, roomAssignments: assignments }] : []),
    };
  }

  function preview() {
    const input = makePayload();
    if (!input) {
      setError('Lengkapi paket, waktu, penempatan peserta, kapasitas setiap ruang, serta pengawas dan proktor yang berbeda.');
      return;
    }
    setReview(undefined); setCanRetryPreview(false);
    void run(async () => {
      const result = await assessmentRequest<Review>(endpoint + '/preview', 'POST', input);
      if (!active.current) return;
      setReview({ input, result });
      // Let React mount the review before moving keyboard focus to it.
      requestAnimationFrame(() => summary.current?.focus());
    });
  }

  function save() {
    const payload = uncertain ?? (review && { ...review.input, version: review.result.version,
      ...(review.result.conflicts.length ? { reason: reason.trim() } : {}) });
    if (!payload) return;
    void run(async () => {
      const result = await assessmentRequest<{ draftCount: number; agendaId: string }>(endpoint, 'POST', payload);
      if (active.current) onSaved(result.draftCount, payload.agenda.opensAt.slice(0, 10), result.agendaId);
    }, cause => {
      if (cause instanceof AssessmentRequestError && cause.status < 500 && cause.status !== 408) {
        setUncertain(undefined); setReview(undefined); setCanRetryPreview(true);
      } else {
        setUncertain(payload);
        setError('Hasil simpan belum terbaca. Periksa hasil untuk memakai permintaan yang sama.');
      }
    });
  }

  function savePattern(fields: SavePatternFields) {
    if (!review) return;
    void run(async () => {
      const saved = await assessmentRequest<PatternSelection>(examRoomPatternsPath, 'POST', {
        ...fields, plan: review.input, reviewVersion: review.result.version,
      });
      if (!active.current) return;
      const currentDay = opens.slice(0, 10);
      const matchesDay = currentDay >= saved.startsOn && currentDay <= saved.endsOn;
      // Source changes the preview fingerprint. Require a new confirmation before a draft is written.
      if (matchesDay || pattern?.id === saved.id) {
        setPattern(matchesDay ? saved : undefined);
        changed();
      }
      setNotice('Pola ' + saved.name + ' · versi ' + saved.revision + ' tersimpan.' +
        (matchesDay ? ' Periksa kembali rencana untuk menyimpan draf.' : ' Gunakan pola untuk tanggal yang dipilih.'));
      requestAnimationFrame(() => summary.current?.focus());
    });
  }

  const blocked = review?.result.conflicts.some(({ removable }) => !removable) ||
    review?.result.packages.some(({ status }) => status === 'different' || status === 'unavailable');
  return <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(19rem,23rem)]">
    <fieldset className="min-w-0 space-y-4" disabled={busy || Boolean(uncertain)}>
      <div className={programPanel}>
        <h3 className="font-semibold">Rombel dan paket soal</h3>
        {rows.length < 15 && <ExamPlanningDraftPicker 
          scope="batch" excluded={rows.map(({ draft }) => draft)} onChange={addDraft} onDenied={deny} />}
        {rows.some(({ packageId }) => !packageId) && <button type="button" className={programButton} onClick={suggest}>
          Pilih paket yang cocok
        </button>}
        {first && <p className={text}>{first.academicYear} · Semester {first.semester}</p>}
      </div>

      <div className={programPanel}>
        <h3 ref={assignmentsHeading} tabIndex={-1} className="font-semibold">Jadwal dan penugasan bersama</h3>
        {first && <ExamRoomPatternPicker key={first.academicYear + ':' + first.semester + ':' + (pattern?.revision ?? 0)}
          academicYear={first.academicYear} semester={first.semester} day={opens.slice(0, 10) || day}
          disabled={busy} replacing={rooms.length > 0} selected={pattern} onApply={applyPattern} onDenied={deny}
          onDetach={() => { setPattern(undefined); changed(); setNotice('Rujukan pola dilepas. Isian jadwal tetap tersedia.'); }} />}
        <ExamRoomWorkbook key={rows.map(({ draft }) => draft.id).join(':')} sessionIds={rows.map(({ draft }) => draft.id)}
          disabled={busy || Boolean(uncertain)} replacesPlacement={rooms.length > 0} onApply={applyWorkbook} onDenied={deny} />
        <label className="grid gap-1 text-sm font-semibold">Nama agenda
          <input className={programField} value={title} maxLength={120} onChange={event => { setTitle(event.target.value); changed(); }} />
        </label>
        <div className="grid gap-2 lg:grid-cols-3">
          {([['Waktu buka (WIB)', opens, setOpens], ['Waktu tutup (WIB)', closes, setCloses], ['Batas masuk (WIB)', entry, setEntry]] as const)
            .map(([label, value, setter], index) => <div key={label} className="grid min-w-0 content-start gap-1 text-sm">
              <label className="font-semibold" htmlFor={timeFieldId + '-' + index}>{label}</label>
              <input id={timeFieldId + '-' + index} aria-describedby={index === 2 ? timeFieldId + '-hint' : undefined}
                className={programField} type="datetime-local" value={value}
                onChange={event => { setter(event.target.value); changed(); }} />
              {index === 2 && <p id={timeFieldId + '-hint'} className={text}>Kosong mengikuti waktu tutup.</p>}
            </div>)}
        </div>
        {grades.map(grade => <div className={'grid gap-2 rounded-lg border p-3 sm:grid-cols-2 sm:items-center ' + border} key={grade}>
          <StaffSelect key={assignmentVersion} label={'Proktor Kelas ' + gradeNames[grade]} initial={people[grade]?.person}
            onPick={person => changeProctor(grade, { person })} onDenied={deny} />
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" checked={people[grade]?.canTransfer ?? false}
              onChange={event => changeProctor(grade, { canTransfer: event.target.checked })} />
            Izinkan pemulihan perangkat
          </label>
        </div>)}
        {rooms.map((room, index) => <div className={'grid gap-2 rounded-lg border p-3 sm:grid-cols-2 ' + border} key={room.id}>
          <div className="min-w-0 space-y-2">
            <label className="grid gap-1 text-sm font-semibold">Nama ruang {index + 1}
              <input className={programField} value={room.room} maxLength={80} onChange={event => changeRoom(room.id, { room: event.target.value })} />
            </label>
            <label className="grid gap-1 text-sm font-semibold">Kapasitas ruang {index + 1}
              <input className={programField} type="number" min={1} max={500} value={room.capacity || ''}
                onChange={event => changeRoom(room.id, { capacity: Number(event.target.value) })} />
            </label>
            <p className={text}>{seats.get(room.id) ?? 0} dari {room.capacity || '—'} kursi terisi</p>
          </div>
          <div className="min-w-0">
            <StaffSelect key={assignmentVersion} label={'Pengawas ruang ' + (room.room || String(index + 1))} initial={room.supervisor}
              onPick={supervisor => changeRoom(room.id, { supervisor })} onDenied={deny} />
            <button type="button" className={'mt-2 ' + programButton} onClick={() => {
              setRooms(previous => previous.filter(item => item.id !== room.id)); changed();
            }}>Hapus ruang {room.room || index + 1}</button>
          </div>
        </div>)}
        {rooms.length < 30 && <button type="button" className={programButton} onClick={() => {
          setRooms(previous => [...previous, { id: crypto.randomUUID(), room: '', capacity: 0 }]); changed();
        }}>Tambah ruang</button>}
      </div>
      {rows.length > 0 && <div className={programPanel}>
        <h3 className="font-semibold">Penempatan dan paket per rombel</h3>
        <p className={text}>Buka rombel untuk menempatkan peserta atau mengganti paket soal.</p>
        {rows.map((row) => {
          const id = row.draft.id;
          const check = review?.result.packages.find(({ sessionId }) => sessionId === id);
          return <details key={id} className={'min-w-0 rounded-lg border px-3 py-1.5 ' + border}
            onToggle={event => {
              if (event.currentTarget.open) setExpanded(previous => previous.has(id) ? previous : new Set([...previous, id]));
            }}>
            <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">
              {row.draft.class?.name} · {row.draft.title}
              <span className={'mt-1 block font-normal ' + text}>{row.draft.durationMinutes} menit · {
                check ? packageLabels[check.status] : row.suggested ? 'Paket cocok · versi ' + row.suggested.version
                  : row.packageId ? 'Paket dipilih' : 'Pilih paket'
              } · {row.assignments ? 'Peserta ditempatkan' : 'Atur peserta'}</span>
            </summary>
            {expanded.has(id) && <DraftSettings row={row} slots={slots} change={changeDraft} onDenied={deny} />}
            <button type="button" className={'my-2 ' + programButton} onClick={() => {
              setRows(previous => previous.filter(item => item.draft.id !== id));
              changed();
            }}>Lepas rombel {row.draft.class?.name}</button>
          </details>;
        })}
      </div>}
    </fieldset>

    <aside aria-label="Ringkasan persiapan" className={programPanel + ' xl:sticky xl:top-24 xl:max-h-[calc(100dvh-7rem)] xl:overflow-y-auto'} tabIndex={-1} ref={summary}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">Ringkasan draf</h3>
        <p className={text}>{rows.length} rombel · {total} peserta · {rooms.length} ruang</p>
      </div>
      {rows.length > 0 && !review && <p className={text + ' text-pretty'}>{rows.filter(({ packageId }) => packageId).length} dari {rows.length} paket dipilih ·
        {' '}{rows.filter(({ assignments }) => assignments).length} dari {rows.length} rombel sudah ditempatkan</p>}
      {error && <p role="alert" className={'rounded-lg border border-amber-500/60 p-2 ' + text}>{error}</p>}
      {notice && <p role="status" className={text}>{notice}</p>}
      {pattern && <p className={text}>Pola rujukan · {pattern.name} · versi {pattern.revision}. Ubah isian di draf untuk tanggal ini.</p>}
      {review && <div className="space-y-2">
        <p>{dateWib(review.input.agenda.opensAt)} – {dateWib(review.input.agenda.closesAt)}</p>
        <p className={text}>Batas masuk {dateWib(review.input.latestEntryAt)}</p>
        <ul className="space-y-1 text-sm">{review.result.packages.map(({ sessionId, status, package: pkg }) =>
          <li key={sessionId} className="break-words">{rows.find(({ draft }) => draft.id === sessionId)?.draft.class?.name} · {
            pkg ? pkg.title + ' · versi ' + pkg.version + ' · ' + pkg.count + ' soal · ' : ''
          }<strong>{packageLabels[status]}</strong></li>)}</ul>
        {review.result.conflicts.length > 0 && <section className={'space-y-2 rounded-lg border p-3 ' + border}>
          <h4 className="font-semibold">Benturan proktor</h4>
          {review.result.conflicts.map(conflict => <p className="break-words text-sm" key={conflict.agendaId + ':' + conflict.grade}>
            {Object.values(people).find(person => person.person?.id === conflict.userId)?.person?.fullName} · {conflict.title} · Kelas {gradeNames[conflict.grade]}.
            {' '}{dateWib(conflict.from)} – {dateWib(conflict.through)}. {conflict.removable
              ? 'Mandat dapat dipindahkan. Belum ada sesi yang memakainya.'
              : 'Mandat tidak dapat dipindahkan. Pilih proktor lain untuk agenda ini.'}
          </p>)}
          {!review.result.conflicts.some(({ removable }) => !removable) &&
            <label className="grid gap-1 text-sm font-semibold">Alasan pemindahan mandat
              <textarea className={programField} minLength={8} maxLength={500} value={reason}
                disabled={busy || Boolean(uncertain)} onChange={event => setReason(event.target.value)} />
            </label>}
        </section>}
        {review.result.packages.every(row => row.status === 'exact' || row.status === 'reordered') && !uncertain &&
          <ExamRoomPatternSave key={review.result.version} day={opens.slice(0, 10)} selected={pattern}
            canRevise={pattern?.classCount === rows.length} busy={busy} onSave={savePattern} />}
      </div>}
      <div className="flex flex-wrap gap-2">
        {uncertain ? <button type="button" className={programPrimary} disabled={busy} onClick={save}>Periksa hasil simpan</button>
          : review ? <button type="button" className={programPrimary} disabled={busy || Boolean(blocked) ||
            (review.result.conflicts.length > 0 && reason.trim().length < 8)} onClick={save}>
            Simpan {review.input.sessions.length} draf jadwal
          </button>
          : <button type="button" className={programPrimary} disabled={!rows.length || busy} onClick={preview}>
            {canRetryPreview ? 'Periksa ulang rencana' : 'Periksa rencana'}
          </button>}
        {busy && <p role="status" className={'self-center ' + text}>Memproses rencana…</p>}
      </div>
    </aside>
  </div>;
}
