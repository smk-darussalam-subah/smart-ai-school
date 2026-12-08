
'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { useFollowUpSlots, type FollowUpSlot as Slot } from './use-follow-up-slots';
import { type FollowUpRequest, type FollowUpCursor as Cursor, followUpLabel, followUpTone as choiceTones,
  followUpRowKey as rowKey, followUpGroupKey as groupKey, followUpName as groupName,
  followUpMeta as groupMeta, groupFollowUps as grouped, followUpQuery } from './exam-follow-up-ui';

type Window = { room: string; opensAt: string; closesAt: string };
type OtherWindow = Window & { title: string };
type Conflict = { sessionId: string; studentId: string; name: string; against: OtherWindow[] };
type RoomSummary = Omit<Slot, 'agenda'> & { distributed: number; latestEntryAt?: string };
type Preview = { version: string; conflicts: Conflict[]; rooms: RoomSummary[]; overCapacity: boolean;
  continuation?: Array<Pick<FollowUpRequest, 'sessionId' | 'studentId'> & { savedCount: number; remainingCount: number }> };
type Position = { sessionId: string; studentId: string; slotId: string; version: string };
type MoveChoice = { key: string; slotId: string };
type Assignments = Record<string, string>;

const endpoint = '/api/backend/exam-schedule/follow-ups';
const alt = 'min-h-11 rounded-lg border border-[var(--staff-line)] px-3 py-2 text-sm font-semibold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-600 disabled:opacity-60';
const primary = alt + ' border-emerald-700 bg-emerald-700 text-white hover:bg-emerald-800';
const field = alt + ' w-full min-w-0 bg-[var(--staff-panel)] text-[var(--staff-text)]';
const panel = 'min-w-0 rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)]';
const panelHeader = 'border-b border-[var(--staff-line)] px-4 py-3 sm:px-5 sm:py-4';
const muted = 'text-sm text-[var(--staff-muted)]';
const columns = 'grid items-start gap-4 lg:grid-cols-[minmax(0,1.9fr)_minmax(0,1fr)]';
const tag = 'inline-flex max-w-full items-center self-start rounded-md px-2 py-1 text-xs font-semibold';
const success = 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200';
const warning = 'bg-amber-100 text-amber-950 dark:bg-amber-950 dark:text-amber-100';
const neutral = 'bg-sky-100 text-sky-950 dark:bg-sky-950 dark:text-sky-100';
const dayKey = new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Jakarta',year:'numeric',month:'2-digit',day:'2-digit'});
const dateLabel = new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',dateStyle:'full'});
const timeLabel = new Intl.DateTimeFormat('id-ID',{timeZone:'Asia/Jakarta',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});

function windowLabel({ opensAt, closesAt }: Window) {
  const open = new Date(opensAt), close = new Date(closesAt);
  return timeLabel.format(open) + '–' + (dayKey.format(open) === dayKey.format(close) ? '' : dateLabel.format(close) + ' ') +
    timeLabel.format(close) + ' WIB';
}
function slotLabel(slot: Slot) { return slot.room + ' · ' + windowLabel(slot); }
function ready(row: FollowUpRequest) { return !row.schedule && Boolean(row.packageId); }
function cohortLabel(grades: number[]) {
  const labels: Record<number,string> = {10:'X',11:'XI',12:'XII'};
  return grades.length ? grades.map(grade=>labels[grade] ?? String(grade)).join(', ') : 'Belum ditugaskan';
}
function fieldsFor(slot: Slot | RoomSummary) {
  return [['Kapasitas ruang',slot.capacity+' kursi'],['Pengawas ruang',slot.supervisor],
    ['Proktor angkatan',cohortLabel(slot.proctorGrades)]] as const;
}

export default function MixedFollowUpPlanner({ rows, next, day, singleGroup = false, onClose, onSaved, onDenied }: {
  rows: FollowUpRequest[]; next: Cursor | null; day?: string; singleGroup?: boolean;
  onClose: () => void; onSaved: (day: string) => void; onDenied: () => void;
}) {
  const [requests,setRequests] = useState(rows);
  const [cursor,setCursor] = useState(next);
  const [selectedDay,setSelectedDay] = useState(day || dayKey.format(new Date()));
  const [assignments,setAssignments] = useState<Assignments>({});
  const [suggestedSlot,setSuggestedSlot] = useState('');
  const [entryLimit,setEntryLimit] = useState<{ slotId: string; input: string } | null>(null);
  const [preview,setPreview] = useState<Preview | null>(null);
  const [latestMove, setLatestMove] = useState<{ key: string; name: string; slotId: string } | null>(null);
  const [moves,setMoves] = useState<Record<string,MoveChoice>>({});
  const [error,setError] = useState('');
  const [busy,setBusy] = useState<'preview' | 'save' | 'more' | null>(null);
  const requestId = useRef('');
  const heading = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(false);
  const groups = useMemo(()=>grouped(requests.filter(ready),groupKey),[requests]);
  const byKey = useMemo(()=>new Map(requests.map(row=>[rowKey(row),row])),[requests]);
  const slotPage = useFollowUpSlots(endpoint, selectedDay, singleGroup ? rows[0]?.durationMinutes : undefined);
  const { slots } = slotPage;
  const slotById = new Map(slots.map(slot=>[slot.id,slot]));
  const conflicts = grouped(preview?.conflicts ?? [],row=>row.studentId);
  const progress = new Map(preview?.continuation?.map(row => [rowKey(row), row]));
  const step = !preview ? 1 : conflicts.length || preview.overCapacity ? 2 : 3;

  function placements(current: Assignments): Position[] {
    return requests.flatMap(row=>{
      const slotId = current[rowKey(row)];
      return ready(row) && slotId ? [{ sessionId: row.sessionId, studentId: row.studentId, slotId, version: row.evidenceVersion }] : [];
    });
  }
  const positions = placements(assignments);
  const overLimit = positions.length > 100;
  const totalStudents = new Set(positions.map(row=>row.studentId)).size;
  const mainSlot = slotById.get(suggestedSlot || positions[0]?.slotId || '') ?? slots[0];
  const slotCount = new Set(positions.map(row=>row.slotId)).size;
  const assignedGroupCount = groups.filter(group=>group.some(row=>assignments[rowKey(row)])).length;

  useEffect(()=>{ mounted.current=true; return ()=>{ mounted.current=false; }; },[]);
  useEffect(()=>{ heading.current?.focus(); },[step]);
  useEffect(()=>{ if (slotPage.denied) onDenied(); },[slotPage.denied,onDenied]);
  useEffect(()=>{
    if (!slotPage.reloadChanged) return;
    setAssignments({});
    setSuggestedSlot('');
    setEntryLimit(null);
    setPreview(null);
    setMoves({});
    setLatestMove(null);
    setError('');
    requestId.current = '';
  },[slotPage.reloadChanged]);

  function updatePlacement(selected: readonly FollowUpRequest[], slotId: string) {
    setAssignments(previous=>({...previous,...Object.fromEntries(selected.map(row=>[rowKey(row),slotId]))}));
    setPreview(null);
    setError('');
  }

  async function act(action: 'preview' | 'save' | 'more', nextAssignments = assignments) {
    if (busy || slotPage.denied || (action === 'save' && (step !== 3 || !requestId.current)) || (action === 'more' && !cursor)) return;
    const planned = placements(nextAssignments);
    if (action !== 'more' && (!planned.length || planned.length>100)) return;
    setBusy(action);
    setError('');
    try {
      const custom = entryLimit?.input && planned.some(row => row.slotId === entryLimit.slotId)
        ? { slotId: entryLimit.slotId, latestEntryAt: entryLimit.input + ':00+07:00' } : undefined;
      const plan = { placements: planned, ...(custom ? { entryLimit: custom } : {}) };
      const response = action === 'more' && cursor
        ? await fetch(endpoint + followUpQuery(cursor),{cache:'no-store'})
        : await fetch(endpoint+'/mixed'+(action==='preview'?'/preview':''),{
          method:'POST',headers:{'Content-Type':'application/json'},
          body:JSON.stringify(action==='save'?{plan,version:preview?.version,requestId:requestId.current}:plan),
        });
      if (!mounted.current) return;
      if (response.redirected || response.status===401 || response.status===403) { onDenied(); return; }
      const data = await response.json().catch(()=>({}));
      if (!mounted.current) return;
      if (!response.ok) {
        if (action==='save' && response.status===409) setPreview(null);
        throw new Error(typeof data.message==='string'?data.message:action==='save'
          ? 'Simpan belum terkonfirmasi. Coba lagi dari rencana ini.' : 'Rencana belum dapat diperiksa. Coba lagi.');
      }
      if (action==='more') {
        setRequests(previous=>[...new Map([...previous,...(data.rows as FollowUpRequest[])].map(row=>[rowKey(row),row])).values()]);
        setCursor(data.next);
      } else if (action==='save') {
        onSaved(selectedDay);
      } else {
        setAssignments(nextAssignments);
        setPreview(data as Preview);
        setMoves({});
        requestId.current=crypto.randomUUID();
      }
    } catch (failure) {
      if (mounted.current) setError(failure instanceof Error ? failure.message : 'Permintaan belum dapat diproses.');
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  const steps = [singleGroup ? 'Atur jadwal' : 'Pilih kelompok', 'Periksa rencana', 'Simpan draf'];
  const first = rows[0];
  const groupTitle = first?.choice === 'continuation' ? 'Jadwalkan lanjutan pengerjaan'
    : first?.choice === 'improvement' ? 'Jadwalkan perbaikan resmi' : 'Jadwalkan susulan penuh';
  const title = step === 1 ? singleGroup ? groupTitle : 'Susun sesi campuran' : step === 3 ? 'Periksa jadwal akhir'
    : conflicts.length ? 'Selesaikan benturan ' + conflicts.length + ' siswa' : 'Periksa kapasitas ruang';
  const hint = step === 1
    ? singleGroup ? 'Pilih jadwal dan ruang untuk peserta dengan paket yang disetujui Guru.'
      : 'Gunakan satu ruang dan waktu untuk beberapa kelompok. Setiap kelompok membawa peserta dan paket soal sendiri.'
    : step === 2 ? 'Periksa penempatan yang ditandai dan pilih slot lain jika diperlukan.'
    : 'Periksa peserta, ruang, dan petugas sebelum menyimpan draf.';
  const roomLabel = step === 1 ? mainSlot?.room
    : preview?.rooms.length===1 ? preview.rooms[0]?.room : (preview?.rooms.length ?? 0)+' slot ruang';

  return <section aria-labelledby="mixed-follow-up-title" className="space-y-4">
    <header>
      <h3 ref={heading} tabIndex={-1} id="mixed-follow-up-title" className="w-fit rounded-sm text-2xl font-bold focus-visible:outline-offset-4 focus-visible:outline-sky-700 dark:focus-visible:outline-sky-300 sm:text-3xl">{title}</h3>
      <p className={'mt-1 max-w-3xl '+muted}>{hint}</p>
      {singleGroup && first && <p className={'mt-1 '+muted}>{groupName(first)} · {groupMeta(first)} · {rows.length} peserta</p>}
    </header>
    <ol aria-label="Tahapan" className="flex flex-wrap gap-x-5 gap-y-2 text-sm font-semibold">
      {steps.map((label,index)=><li key={label} aria-current={step===index+1?'step':undefined} className="flex items-center gap-2">
        <span className={'grid size-6 shrink-0 place-items-center rounded-full border border-[var(--staff-line)] '+
          (step===index+1?'border-emerald-700 bg-emerald-700 text-white':'bg-[var(--staff-panel)] text-[var(--staff-muted)]')}
          aria-hidden="true">{index+1}</span>{label}
      </li>)}
    </ol>
    {roomLabel && selectedDay && <div className={panel+' flex flex-wrap items-center justify-between gap-2 px-4 py-3 sm:px-5'}>
      <div><h4 className="font-bold">{roomLabel}</h4><p className={muted}>{dateLabel.format(new Date(selectedDay+'T12:00:00+07:00'))}
        {step===1&&mainSlot?' · '+windowLabel(mainSlot):' · '+totalStudents+' siswa unik · '+positions.length+' penempatan'}</p></div>
      <span className={tag+' '+(step===1?neutral:step===2?warning:success)}>
        {step===1?'Rencana sesi':step===2?'Perlu diselesaikan':'Pemeriksaan lulus'}</span>
    </div>}
    {error && <p role="alert" className={'rounded-lg p-3 text-sm '+warning}>{error}</p>}
    {slotPage.reloadChanged && !slotPage.loading && !slotPage.error && <p role="status" className={muted}>
      Daftar slot diperbarui. Periksa kembali ruang dan penempatan peserta.
    </p>}
    {step !== 3 && (slotPage.loading || slotPage.error || slotPage.next) && <div className="flex flex-wrap items-center gap-2">
      {slotPage.loading && <p role="status" className={muted}>Memuat slot ruang…</p>}
      {slotPage.error && !slotPage.loading && <>
        <p role="alert" className={muted}>{slotPage.error}</p>
        <button type="button" className={alt} disabled={Boolean(busy)} onClick={slotPage.retry}>Muat ulang slot</button>
      </>}
      {slotPage.next && !slotPage.error && <button type="button" className={alt}
        disabled={slotPage.loading || Boolean(busy)} onClick={slotPage.loadMore}>Muat slot lain</button>}
    </div>}

    {step===1 && <div className={columns}>
      <aside className={panel + ' lg:col-start-2 lg:row-start-1'}>
        <div className={panelHeader}><h4 className="font-bold">Ruang dan petugas</h4></div>
        <div className="space-y-3 p-4 sm:px-5">
          <label className="grid gap-1 text-sm font-semibold">Tanggal slot (WIB)
            <input type="date" className={field} value={selectedDay} disabled={Boolean(busy)} onChange={event=>{
              slotPage.reset();setSelectedDay(event.target.value);setSuggestedSlot('');setEntryLimit(null);updatePlacement(requests,'');
            }}/>
          </label>
          {slots.length > 0 && <label className="grid gap-1 text-sm font-semibold">Slot awal
              <select className={field} value={mainSlot?.id??''} disabled={Boolean(busy)} onChange={event=>{
                  setSuggestedSlot(event.target.value);
                  setEntryLimit(null);
                  if (singleGroup) updatePlacement(requests, event.target.value);
                }}>
                {slots.map(slot=><option key={slot.id} value={slot.id}>{slotLabel(slot)}</option>)}
              </select>
            </label>}
          {selectedDay && !slotPage.loading && !slotPage.error && !slotPage.denied && !slots.length &&
            <p role="status" className={muted}>Belum ada slot sesuai. Periksa durasi dan ruang di Operasional Ujian atau pilih tanggal lain.</p>}
          {singleGroup && mainSlot && <label className="grid gap-1 text-sm font-semibold">Batas masuk (WIB)
            <input type="datetime-local" step={60} className={field}
              value={entryLimit?.slotId === mainSlot.id ? entryLimit.input : ''} disabled={Boolean(busy)}
              onChange={event=>{setEntryLimit({slotId:mainSlot.id,input:event.target.value});setError('');}} />
            <span className={muted}>Jika dikosongkan, batas masuk mengikuti jam tutup slot.</span>
          </label>}
          {mainSlot&&<dl className="divide-y divide-[var(--staff-line)] text-sm">{[
            ...fieldsFor(mainSlot), ...(singleGroup && first?.durationMinutes ? [['Durasi per peserta',first.durationMinutes+' menit']] : []),
          ].map(([label,value])=>
            <div key={label} className="flex justify-between gap-3 py-2"><dt className={muted}>{label}</dt>
              <dd className="text-right font-semibold">{value}</dd></div>)}</dl>}
        </div>
      </aside>
      <section className={panel + ' lg:col-start-1 lg:row-start-1'}>
        <div className={panelHeader}><h4 className="font-bold">{singleGroup ? 'Paket dan peserta' : assignedGroupCount ? assignedGroupCount+' kelompok dipilih' : 'Pilih kelompok'}</h4>
          <p className={muted}>{totalStudents} siswa unik · {positions.length} penempatan · {slotCount} slot</p></div>
        <div className="divide-y divide-[var(--staff-line)]">
          {groups.map(group=>{
            const first=group[0]!;
            const count=group.filter(row=>assignments[rowKey(row)]).length;
            const selectedSlots=[...new Set(group.map(row=>assignments[rowKey(row)] ?? ''))];
            return <section key={groupKey(first)} className="grid items-start gap-2 p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:px-5">
              <details className="group min-w-0 text-sm">
                <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center gap-x-3 gap-y-1 rounded [&::-webkit-details-marker]:hidden">
                  <span className={tag+' '+choiceTones[first.choice]}>{followUpLabel[first.choice]}</span>
                  <span className="min-w-0 flex-1 basis-44 break-words"><strong className="block">{groupName(first)}</strong>
                    <span className={'block '+muted}>{groupMeta(first)} · {group.length} peserta diusulkan{count > 0 && ' · ' + count + ' ditempatkan'}</span></span>
                  <span className="shrink-0 font-semibold underline decoration-[var(--staff-line)] underline-offset-4 group-open:hidden">Lihat peserta</span>
                  <span className="hidden shrink-0 font-semibold underline decoration-[var(--staff-line)] underline-offset-4 group-open:inline">Tutup daftar peserta</span>
                </summary>
                <div className="mt-3 space-y-3">
                  <label className="grid gap-1 font-semibold">Slot kelompok
                    <select aria-label={'Slot kelompok '+groupName(first)+' '+first.className+' '+followUpLabel[first.choice]}
                      className={field} value={selectedSlots.length===1?selectedSlots[0]:'__mixed'}
                      disabled={!slots.length||Boolean(busy)} onChange={event=>updatePlacement(group,event.target.value)}>
                      <option value="">Belum ditempatkan</option>
                      {selectedSlots.length>1&&<option value="__mixed" disabled>Slot berbeda per peserta</option>}
                      {slots.map(slot=><option key={slot.id} value={slot.id}>{slotLabel(slot)}</option>)}
                    </select>
                  </label>
                  <div className="grid gap-3 sm:grid-cols-2">{group.map(row=><label key={rowKey(row)} className="grid min-w-0 gap-1 font-medium">
                    {row.name}
                    <select className={field} disabled={!slots.length||Boolean(busy)} value={assignments[rowKey(row)]??''}
                      onChange={event=>updatePlacement([row],event.target.value)}>
                      <option value="">Belum ditempatkan</option>
                      {slots.map(slot=><option key={slot.id} value={slot.id}>{slotLabel(slot)}</option>)}
                    </select>
                  </label>)}</div>
                </div>
              </details>
              {!singleGroup && <button type="button" className={alt+' justify-self-start sm:justify-self-end'} disabled={Boolean(busy) || !mainSlot}
                onClick={()=>updatePlacement(group,count===group.length ? '' : mainSlot!.id)}>
                {count===group.length?'Lepas kelompok':'Pilih kelompok'}
              </button>}
            </section>;
          })}
        </div>
        {!groups.length&&<p role="status" className="p-4 text-sm">Belum ada usulan dengan paket disetujui.</p>}
        {overLimit&&<p role="alert" className="px-4 py-2 text-sm">Pilih maksimal 100 penempatan untuk satu penyimpanan.</p>}
        <footer className="flex flex-wrap justify-end gap-2 border-t border-[var(--staff-line)] p-4 sm:px-5">
          <button type="button" className={alt+' mr-auto'} disabled={Boolean(busy)} onClick={onClose}>Kembali ke usulan</button>
          {cursor&&<button type="button" className={alt} disabled={Boolean(busy)} onClick={()=>void act('more')}>Muat kelompok lain</button>}
          <button type="button" className={primary} disabled={Boolean(busy)||(!positions.length && !(singleGroup && mainSlot))||overLimit} onClick={()=>{
            const next = singleGroup && !positions.length && mainSlot
              ? Object.fromEntries(requests.map(row=>[rowKey(row),mainSlot.id])) : assignments;
            void act('preview', next);
          }}>
            {busy==='preview'?'Memeriksa…':'Periksa rencana'}
          </button>
        </footer>
      </section>
    </div>}

    {step===2 && preview && <div className={columns}>
      <div className="space-y-4">
        {conflicts.map(person=>{
          const first=person[0]!;
          const selection=moves[first.studentId]??{key:'',slotId:''};
          const moving=byKey.get(selection.key);
          const currentSlot=moving ? assignments[rowKey(moving)] : '';
          const alternatives=slots.filter(slot=>slot.id!==currentSlot);
          return <section key={first.studentId} className={panel+' overflow-hidden'}>
            <div className={panelHeader+' '+warning}><h4 className="font-bold">{first.name}</h4>
              <p className="text-sm">Siswa ini tercantum pada jadwal yang sama atau beririsan.</p></div>
            <dl className="grid gap-3 p-4 sm:grid-cols-2 sm:px-5">{person.map(issue=>{
              const row=byKey.get(rowKey(issue)), slot=slotById.get(assignments[rowKey(issue)]??'');
              return <div key={rowKey(issue)} className="space-y-2 rounded-lg border border-[var(--staff-line)] p-3">
                {selection.key && <div className="text-sm font-bold">{rowKey(issue) === selection.key ? 'Penempatan yang dipindah' : 'Tetap pada slot sekarang'}</div>}
                {row&&<span className={tag+' '+choiceTones[row.choice]}>{followUpLabel[row.choice]}</span>}
                <div className="min-w-0 flex-1 basis-52">
                  <dt className="break-words font-semibold">{row?groupName(row):issue.name}</dt>
                  <dd className={muted}>{slot?slotLabel(slot):''}</dd>
                  {issue.against.map((other,index)=><dd key={index} className={'break-words '+muted}>
                    Beririsan dengan {other.title} · {other.room} · {windowLabel(other)}
                  </dd>)}
                </div>
              </div>;
            })}</dl>
            <div className="grid gap-3 border-t border-[var(--staff-line)] p-4 text-sm sm:grid-cols-2 sm:px-5">
              <label className="grid min-w-0 gap-1 font-semibold">Penempatan yang dipindah
                <select className={field} disabled={Boolean(busy)} value={selection.key}
                  onChange={event=>setMoves(previous=>({...previous,[first.studentId]:{key:event.target.value,slotId:''}}))}>
                  <option value="">Pilih penempatan</option>
                  {person.map(issue=>{
                    const row=byKey.get(rowKey(issue));
                    return row?<option key={rowKey(row)} value={rowKey(row)}>{groupName(row)} · {followUpLabel[row.choice]}</option>:null;
                  })}
                </select>
              </label>
              <label className="grid min-w-0 gap-1 font-semibold">Slot pengganti
                <select className={field} disabled={!moving||Boolean(busy)} value={selection.slotId}
                  onChange={event=>setMoves(previous=>({...previous,[first.studentId]:{...selection,slotId:event.target.value}}))}>
                  <option value="">Pilih slot pengganti</option>
                  {alternatives.map(slot=><option key={slot.id} value={slot.id}>{slotLabel(slot)}</option>)}
                </select>
              </label>
              <div className="flex justify-end sm:col-span-2">
                <button type="button" className={primary} disabled={!moving||!selection.slotId||Boolean(busy)}
                  onClick={() => {
                    setLatestMove({ key: selection.key, name: first.name, slotId: selection.slotId });
                    void act('preview', { ...assignments, [selection.key]: selection.slotId });
                  }}>
                  {busy==='preview'?'Memeriksa…':'Pindahkan '+first.name}
                </button>
              </div>
            </div>
          </section>;
        })}
        {preview.overCapacity&&<section className={panel+' p-4 sm:px-5'}><h4 className="font-bold">Kapasitas ruang terlampaui</h4>
          {preview.rooms.filter(room=>room.distributed>room.capacity).map(room=><p key={room.id} className={muted}>
            {room.room} · {windowLabel(room)} · {room.distributed}/{room.capacity} kursi
          </p>)}</section>}
      </div>
      <aside className={panel} aria-label="Ringkasan pemeriksaan">
        <div className={panelHeader}><h4 className="font-bold">Ringkasan pemeriksaan</h4></div>
        <div className="space-y-3 p-4 text-sm sm:px-5">
          <p>{totalStudents} siswa unik · {positions.length} penempatan</p>
          <p>{conflicts.length ? conflicts.length+' siswa perlu dipindah' : 'Sesuaikan peserta dengan kapasitas ruang.'}</p>
          <p className={muted}>Penempatan lain tetap pada rencana semula.</p>
          <button type="button" className={alt+' w-full'} disabled={Boolean(busy)} onClick={()=>setPreview(null)}>Ubah pilihan kelompok</button>
          <button type="button" className={primary+' w-full'} disabled>Simpan draf jadwal</button>
        </div>
      </aside>
    </div>}

    {step===3 && preview && <>
      {latestMove && assignments[latestMove.key] === latestMove.slotId && <p role="status" className="rounded-lg bg-[var(--staff-inset)] p-3 text-sm">
        <strong>{latestMove.name}</strong> dipindahkan ke {slotById.has(latestMove.slotId) ? slotLabel(slotById.get(latestMove.slotId)!) : 'slot pengganti'}. Peserta lain tetap pada rencana semula.
      </p>}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {[...preview.rooms].sort((a, b) => a.opensAt.localeCompare(b.opensAt)).map((room, index) => {
          const roomGroups=grouped(requests.filter(row=>assignments[rowKey(row)]===room.id),groupKey);
          return <section key={room.id} className={panel}>
            <div className={panelHeader}><h4 className="font-bold">Sesi {index + 1} · {windowLabel(room)}</h4>
              <p className={muted}>{room.room}</p>
              <p className={muted}>{room.distributed}/{room.capacity} kursi · {room.supervisor} · Proktor {cohortLabel(room.proctorGrades)}</p>
              {room.latestEntryAt && <p className={muted}>Batas masuk {timeLabel.format(new Date(room.latestEntryAt))} WIB</p>}</div>
            <div className="divide-y divide-[var(--staff-line)]">
              {roomGroups.map(group=>{
                const first=group[0]!;
                return <details key={groupKey(first)} className="px-4 sm:px-5">
                  <summary className="min-h-11 cursor-pointer py-3 text-sm">
                    <span className={tag+' mr-2 '+choiceTones[first.choice]}>{followUpLabel[first.choice]}</span>
                    <strong>{groupName(first)}</strong>
                    <span className={'mt-1 block '+muted}>{groupMeta(first)} · {group.length} peserta</span>
                  </summary>
                  <ul aria-label={'Peserta '+groupName(first)} className="space-y-1 pb-3 text-sm">
                    {group.map(row=>{
                      const evidence = progress.get(rowKey(row));
                      return <li className="flex flex-wrap items-center justify-between gap-2 py-1" key={rowKey(row)}>
                        <span className="min-w-0 break-words">{row.name}</span>
                        {evidence && <span className={muted}>{evidence.savedCount} tersimpan · {evidence.remainingCount} soal tersisa</span>}
                      </li>;
                    })}
                  </ul>
                </details>;
              })}
            </div>
          </section>;
        })}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className={alt} disabled={Boolean(busy)} onClick={()=>{setPreview(null);setError('');}}>Ubah rencana</button>
        <button type="button" className={primary} disabled={Boolean(busy)} onClick={()=>void act('save')}>
          {busy==='save'?'Menyimpan…':'Simpan draf jadwal'}
        </button>
      </div>
    </>}
  </section>;
}

