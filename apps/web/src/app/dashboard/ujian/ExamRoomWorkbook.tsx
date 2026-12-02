'use client';

import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';
import { AssessmentRequestError, assessmentRequest, programButton, programField } from './assessment-program-client';
import type { ExamRoomPrintView } from './exam-room-print';

export type RoomWorkbookReview = {
  rooms: { code: string; name: string; capacity: number; location: string }[];
  placements: { source: string; studentId: string; name: string; nis: string; className: string; sessionId: string;
    number: string; room: string; seat: string; confirm: boolean }[];
  issues: string[];
  uncovered: { className: string; count: number; active: number }[];
  otherClasses: number;
  schoolName: string; academicYear: string; semester: number;
};

async function downloadTemplate() {
  const head = (value: string) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#065F46', textColor: '#FFFFFF' });
  const { default: writeExcel } = await import('write-excel-file/browser');
  await writeExcel([
    { sheet: 'RUANG', data: [['Kode Ruang', 'Nama Ruang', 'Kapasitas', 'Lokasi'].map(head)],
      columns: [20, 30, 16, 34].map(width => ({ width })), stickyRowsCount: 1 },
    { sheet: 'PESERTA', data: [['No. Peserta', 'Rombel', 'NIS', 'Nama Peserta', 'Kode Ruang', 'No. Kursi'].map(head)],
      columns: [32, 18, 20, 38, 18, 16].map(width => ({ width })), stickyRowsCount: 1 },
    { sheet: 'PANDUAN', data: [[head('Cara mengisi template')],
      ['RUANG: tulis kode dan nama unik, kapasitas angka, serta lokasi bila ada.'],
      ['PESERTA: isi satu baris per siswa. Gunakan nama rombel sesuai DIIS.'],
      ['Atur No. Peserta dan NIS sebagai Teks sebelum mengisi agar nol awal tetap tersimpan.'],
      ['Isi NIS DIIS atau nama persis pada DIIS. Tanpa NIS, konfirmasi padanan di pratinjau.'],
      ['Salin peserta dari arsip HP dan LAB. Jangan salin ulang dari lembar daftar hadir.'],
      ['Isi Kode Ruang dari lembar RUANG. Nomor kursi opsional. Simpan sebagai .xlsx.'],
    ], columns: [{ width: 96 }] },
  ]).toFile('template-ruang-ujian-diis.xlsx');
}

const maxWorkbookBytes = 512 * 1024;
export function ExamRoomWorkbook({ sessionIds, disabled, replacesPlacement, onApply, onDenied }: {
  sessionIds: string[]; disabled: boolean; replacesPlacement: boolean;
  onApply: (value: RoomWorkbookReview) => void; onDenied: () => void;
}) {
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<RoomWorkbookReview>();
  const [confirmed, setConfirmed] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [printView, setPrintView] = useState<ExamRoomPrintView>('roster');
  const [printRoom, setPrintRoom] = useState('');
  const pending = useRef<AbortController>(null);
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => () => pending.current?.abort(), []);

  function changeFile(event: ChangeEvent<HTMLInputElement>) {
    setFile(event.target.files?.[0]); setError(''); setNotice(''); setPreview(undefined);
    setConfirmed(new Set()); setPrintRoom('');
  }

  async function inspect(popup?: Window) {
    const printing = Boolean(popup);
    if (!file || pending.current || disabled) { popup?.close(); return; }
    if (!printing) { setPreview(undefined); setConfirmed(new Set()); }
    setError(''); setNotice('');
    if (!/\.xlsx$/i.test(file.name) || file.size > maxWorkbookBytes) {
      setError('Pilih berkas .xlsx maksimal 512 KB. Untuk .xls, salin data ke template dan simpan sebagai .xlsx.');
      popup?.close();
      return;
    }
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      const value = await assessmentRequest<RoomWorkbookReview>('exam-schedule/operations/agenda-drafts/room-workbook',
        'POST', { contentBase64: btoa(binary), sessionIds }, request.signal);
      if (!request.signal.aborted) {
        setPreview(value);
        if (popup) {
          if (JSON.stringify(preview) !== JSON.stringify(value)) {
            setConfirmed(new Set()); setPrintRoom('');
            setError('Data peserta berubah. Periksa hasil terbaru sebelum mencetak.');
            return;
          }
          const { showExamRoomPrint } = await import('./exam-room-print');
          if (request.signal.aborted || popup.closed) return;
          showExamRoomPrint(popup, value, printView, printRoom);
          popup = undefined;
        }
        if (!printing) requestAnimationFrame(() => result.current?.focus());
      }
    } catch (cause) {
      if (request.signal.aborted) return;
      if (cause instanceof AssessmentRequestError && [401, 403].includes(cause.status)) { onDenied(); return; }
      setError(cause instanceof Error ? cause.message : 'Excel belum dapat diperiksa.');
    } finally {
      popup?.close();
      if (pending.current === request) {
        pending.current = null;
        if (!request.signal.aborted) setBusy(false);
      }
    }
  }

  const requiresConfirmation = preview?.placements.filter(row => row.confirm) ?? [];
  const isReady = preview && preview.placements.length > 0 && !preview.issues.length && !preview.uncovered.length &&
    requiresConfirmation.every(row => confirmed.has(row.studentId));
  const totals = new Map<string, number>();
  for (const row of preview?.placements ?? []) totals.set(row.room, (totals.get(row.room) ?? 0) + 1);
  return <details className="rounded-lg border border-[var(--staff-line,#cbd5e1)] px-3">
    <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold">
      <FileSpreadsheet className="mr-2 inline size-4 align-text-bottom" aria-hidden /> Isi penempatan dari Excel
    </summary>
    <div className="space-y-3 pb-3">
      <p className="text-sm">Unggah pembagian ruang sekali untuk mengisi peserta dari rombel yang dipilih.</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={programButton} onClick={() => {
          setError('');
          void downloadTemplate().catch(() => setError('Template belum dapat diunduh. Coba lagi.'));
        }}><Download className="mr-2 inline size-4 align-text-bottom" aria-hidden /> Unduh template Excel</button>
        <label className="grid min-w-0 grow gap-1 text-sm">Berkas pembagian ruang
          <input type="file" accept=".xlsx" className={programField} disabled={busy} onChange={changeFile} />
        </label>
        <button type="button" className={programButton} disabled={!file || !sessionIds.length || disabled || busy}
          onClick={() => { void inspect(); }}>Periksa file</button>
      </div>
      {!sessionIds.length && <p className="text-sm">Pilih rombel terlebih dahulu agar DIIS dapat mencocokkan akun peserta.</p>}
      {busy && <p role="status" className="text-sm">Memeriksa peserta dan ruang…</p>}
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-200">{error}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {preview && <div ref={result} tabIndex={-1} className="space-y-2 rounded-lg border border-[var(--staff-line,#cbd5e1)] p-3">
        <p className="font-semibold">{preview.placements.length} peserta cocok · {preview.rooms.length} ruang</p>
        {preview.otherClasses > 0 && <p className="text-sm">{preview.otherClasses} baris dari rombel lain tidak ikut rencana ini.</p>}
        {preview.rooms.length > 0 && <details>
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Rincian kapasitas ruang</summary>
          <dl className="max-h-48 space-y-1 overflow-auto text-sm">
            {preview.rooms.map(room => <div key={room.code} className="flex flex-wrap justify-between gap-x-2">
              <dt>{room.name}</dt><dd>{totals.get(room.code)} / {room.capacity} kursi terisi</dd>
            </div>)}
          </dl>
        </details>}
        {(preview.issues.length > 0 || preview.uncovered.length > 0) && <div role="alert" className="text-sm text-rose-700 dark:text-rose-200">
          <p className="font-semibold">Perbaiki berkas lalu periksa kembali.</p>
          <ul className="max-h-56 list-disc space-y-1 overflow-auto pl-5">
            {preview.issues.map(issue => <li key={issue}>{issue}</li>)}
            {preview.uncovered.map(row => <li key={row.className}>{row.className} · {
              row.active ? row.count + ' peserta aktif belum ditempatkan' : 'tidak memiliki peserta aktif'
            }</li>)}
          </ul>
        </div>}
        {requiresConfirmation.length > 0 && <fieldset className="space-y-1">
          <legend className="text-sm font-semibold">Konfirmasi padanan tanpa NIS</legend>
          <div className="max-h-48 overflow-auto">
            {requiresConfirmation.map(row => <label key={row.studentId} className="flex min-h-11 items-center gap-2 text-sm">
              <input type="checkbox" checked={confirmed.has(row.studentId)} onChange={event => {
                const checked = event.target.checked;
                setConfirmed(previous => {
                  const next = new Set(previous);
                  if (checked) next.add(row.studentId); else next.delete(row.studentId);
                  return next;
                });
              }} /> <span>{row.name} · NIS {row.nis} · {row.className} · {row.number}</span>
            </label>)}
          </div>
        </fieldset>}
        {isReady && <details className="space-y-2 rounded-lg border border-[var(--staff-line,#cbd5e1)] p-2">
          <summary className="min-h-11 cursor-pointer py-2 text-sm font-semibold">Cetak pratinjau ruang dan kartu</summary>
          <div className="flex flex-wrap items-end gap-2">
            <label className="grid grow gap-1 text-sm">Berkas cetak
              <select className={programField} value={printView} onChange={event => setPrintView(event.target.value as ExamRoomPrintView)}>
                <option value="roster">Daftar petugas</option><option value="door">Daftar tempel</option><option value="cards">Kartu ujian</option>
              </select>
            </label>
            <label className="grid grow gap-1 text-sm">Ruang untuk dicetak
              <select className={programField} value={printRoom} onChange={event => setPrintRoom(event.target.value)}>
                <option value="">Semua ruang</option>
                {preview.rooms.map(room => <option key={room.code} value={room.code}>{room.name}</option>)}
              </select>
            </label>
            <button type="button" className={programButton} disabled={busy || disabled} onClick={() => {
              if (pending.current) return;
              const popup = window.open('', '_blank');
              if (!popup) { setError('Izinkan pop-up untuk DIIS agar pratinjau cetak dapat dibuka.'); return; }
              popup.opener = null;
              popup.document.body.textContent = 'Memeriksa izin cetak…';
              void inspect(popup);
            }}>Buka pratinjau cetak</button>
          </div>
        </details>}
        <button type="button" className={programButton} disabled={!isReady || disabled || busy}
          onClick={() => {
            onApply(preview); setPreview(undefined); setConfirmed(new Set());
            setNotice('Penempatan terisi. Periksa petugas, jam, dan kapasitas sebelum menyimpan draf.');
          }}>{replacesPlacement ? 'Ganti penempatan dengan hasil Excel' : 'Isi penempatan'}</button>
      </div>}
    </div>
  </details>;
}
