'use client';

import { useEffect, useRef, useState } from 'react';
import { assessmentRequest, programButton, programField } from './assessment-program-client';
import type { ExamRoomPrintData, ExamRoomPrintView } from './exam-room-print';

export function ExamAgendaPrintControls({ agendaId, rooms }: {
  agendaId: string;
  rooms: { id: string; room: string }[];
}) {
  const [view, setView] = useState<ExamRoomPrintView>('roster');
  const [roomId, setRoomId] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController>(null);
  useEffect(() => () => pending.current?.abort(), []);

  async function openPrint() {
    if (pending.current) return;
    setError('');
    const popup = window.open('', '_blank');
    if (!popup) { setError('Izinkan pop-up DIIS untuk membuka dokumen cetak.'); return; }
    popup.opener = null;
    popup.document.body.textContent = 'Memuat dokumen agenda…';
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    let prepared = false;
    try {
      const query = new URLSearchParams({ view, ...(roomId && { roomId }) });
      const result = await assessmentRequest<ExamRoomPrintData>('exam-schedule/operations/agendas/' + agendaId + '/print?' + query,
        'GET', undefined, controller.signal);
      const { showExamRoomPrint } = await import('./exam-room-print');
      if (controller.signal.aborted || popup.closed) return;
      showExamRoomPrint(popup, result, view);
      prepared = true;
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Dokumen belum tersedia.');
    } finally {
      if (!prepared) popup.close();
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <details className="border-t border-[var(--staff-line,#cbd5e1)]">
    <summary className="min-h-11 cursor-pointer py-3 text-sm font-semibold">Cetak daftar dan kartu agenda</summary>
    <div className="space-y-2 pb-2">
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="grid min-w-0 gap-1 text-sm">Dokumen agenda
          <select className={programField} value={view} onChange={event => setView(event.target.value as ExamRoomPrintView)} disabled={busy}>
            <option value="roster">Daftar petugas</option><option value="door">Daftar tempel</option><option value="cards">Kartu peserta</option>
          </select>
        </label>
        <label className="grid min-w-0 gap-1 text-sm">Ruang dokumen
          <select className={programField} value={roomId} onChange={event => setRoomId(event.target.value)} disabled={busy}>
            <option value="">Semua ruang agenda</option>
            {rooms.map(room => <option key={room.id} value={room.id}>{room.room}</option>)}
          </select>
        </label>
      </div>
      <button type="button" className={programButton} disabled={busy} onClick={() => { void openPrint(); }}>
        {busy ? 'Memuat dokumen…' : 'Buka dokumen cetak'}
      </button>
      {error && <p role="alert" className="text-sm text-rose-700 dark:text-rose-200">{error}</p>}
    </div>
  </details>;
}
