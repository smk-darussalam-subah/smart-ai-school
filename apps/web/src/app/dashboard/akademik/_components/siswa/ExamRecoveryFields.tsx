'use client';

import { useRef, useState, type FormEvent } from 'react';
import { getAssessmentDeviceId } from '@/lib/assessment-device';
import { assessmentRequest, programButton, programField, programPrimary } from '@/app/dashboard/ujian/assessment-program-client';

export function ExamRecoveryFields({ sessionId, onRecovered }: { sessionId: string; onRecovered: () => void }) {
  const [requested, setRequested] = useState(false);
  const [backupDevice, setBackupDevice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const flight = useRef(false);
  const entry = useRef<HTMLInputElement>(null);

  async function send(code?: string) {
    if (flight.current) return;
    const deviceId = getAssessmentDeviceId();
    if (!deviceId) {
      setError('Perangkat belum dapat dikenali. Hubungi Pengawas.');
      return;
    }
    flight.current = true; setBusy(true); setError('');
    try {
      const action = code === undefined ? 'request' : 'redeem';
      await assessmentRequest('exam-schedule/recovery/' + sessionId + '/' + action, 'POST',
        code === undefined ? { deviceId } : { code, deviceId });
      if (code === undefined) {
        setRequested(true);
        requestAnimationFrame(() => entry.current?.focus());
      } else {
        onRecovered();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Pemulihan belum berhasil. Hubungi Pengawas.');
    } finally { flight.current = false; setBusy(false); }
  }

  function redeem(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get('code') ?? '');
    void send(code.trim().toUpperCase());
  }

  return <section aria-label="Pemulihan perangkat" className="space-y-3 rounded-xl border border-[var(--border)] p-3">
    <h3 className="font-semibold">Pulihkan di perangkat ini</h3>
    <p className="text-sm">Minta Pengawas memverifikasi identitas dan perangkat ini. Jawaban yang sudah dikonfirmasi tetap tersedia.</p>
    {error && <p role="alert" className="text-sm text-[var(--text)]">{error}</p>}
    <button type="button" disabled={busy} className={programButton} onClick={() => void send()}>
      {requested ? 'Ajukan ulang jika kedaluwarsa' : 'Ajukan pemulihan perangkat'}
    </button>
    <details className="text-sm" onToggle={event => {
      setBackupDevice(event.currentTarget.open ? getAssessmentDeviceId() : undefined);
    }}>
      <summary className="cursor-pointer py-2">Kode perangkat untuk bantuan Panitia</summary>
      <p className="break-all font-mono">{backupDevice ?? 'Perangkat belum dikenali.'}</p>
    </details>
    {requested && <form onSubmit={redeem} className="space-y-2">
      <p role="status" className="text-sm">Masukkan kode empat karakter dari Proktor atau Panitia.</p>
      <label className="grid gap-1 text-sm">Kode pemulihan
        <input ref={entry} name="code" className={programField} minLength={4} maxLength={4}
          pattern="[A-Za-z0-9]{4}" autoComplete="off" autoCapitalize="characters" spellCheck={false} required />
      </label>
      <button type="submit" disabled={busy} className={programPrimary}>Konfirmasi kode</button>
    </form>}
  </section>;
}

