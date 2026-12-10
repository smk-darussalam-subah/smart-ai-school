'use client';

import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { allocateAssessmentWeights, type AssessmentWeightConfig } from '@smk/types';
import {
  AssessmentRequestError,
  assessmentRequest,
  programButton,
  programPrimary,
} from '../../ujian/assessment-program-client';
import AssessmentWeightPanel, { assessmentWeightField, formatAssessmentPoints } from './AssessmentWeightPanel';

type CorrectionWeights = {
  questions: { id: string; type: string; points: number }[];
  config: AssessmentWeightConfig;
  version: string;
  kktp?: { value: number | null; provenance: 'module' | 'config' | 'system_default' | 'unconfigured' };
  makeupKktp?: { thresholds: number[]; missingCount: number } | null;
};

const point = (value: number) => formatAssessmentPoints.format(value);
const labels: Record<string, string> = {
  multiple_choice: 'Pilihan ganda',
  true_false: 'Benar/salah',
  matching: 'Menjodohkan',
  essay: 'Esai',
};

export default function AssessmentCorrectionWeights({ sessionId, sessionTitle, onSaved }: {
  sessionId: string;
  sessionTitle: string;
  onSaved: () => void;
}) {
  const path = `assessment/sessions/${sessionId}/correction-weights`;
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const request = useRef<AbortController | null>(null);
  const [visible, setVisible] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reloadRequired, setReloadRequired] = useState(false);
  const [snapshot, setSnapshot] = useState<CorrectionWeights | null>(null);
  const [config, setConfig] = useState<AssessmentWeightConfig | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const allocation = useMemo(() => snapshot && config
    ? allocateAssessmentWeights(snapshot.questions, config) : null, [config, snapshot]);
  const hasEssay = snapshot?.questions.some(({ type }) => type === 'essay') ?? false;
  const hasObjective = snapshot?.questions.some(({ type }) => type !== 'essay') ?? false;
  const hasChanges = snapshot && allocation?.ok &&
    snapshot.questions.some(({ id, points }) => allocation.points[id] !== points);

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (visible) heading.current?.focus();
  }, [visible]);

  async function load() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setVisible(true);
    setLoading(true);
    setError(null);
    setNotice(null);
    setSnapshot(null);
    setConfig(null);
    try {
      const current = await assessmentRequest<CorrectionWeights>(path, 'GET', undefined, controller.signal);
      if (controller.signal.aborted) return;
      setSnapshot(current);
      setConfig(current.config);
      setReloadRequired(false);
    } catch (failure) {
      if (!controller.signal.aborted)
        setError(failure instanceof Error ? failure.message : 'Bobot belum dapat dimuat.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  function close() {
    request.current?.abort();
    setVisible(false);
    setReason('');
    trigger.current?.focus();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!snapshot || !config || !hasChanges || saving || reloadRequired || reason.trim().length < 5) return;
    const controller = new AbortController();
    request.current = controller;
    setSaving(true);
    setError(null);
    try {
      const result = await assessmentRequest<{ recalculatedCount: number }>(path, 'PATCH',
        { version: snapshot.version, config, reason }, controller.signal);
      if (controller.signal.aborted) return;
      setNotice(`Bobot disimpan. Nilai untuk ${result.recalculatedCount} jawaban dihitung ulang.`);
      close();
      onSaved();
    } catch (failure) {
      if (controller.signal.aborted) return;
      setError(failure instanceof Error ? failure.message : 'Penyimpanan belum dapat dipastikan.');
      if (failure instanceof AssessmentRequestError && [401, 403, 404].includes(failure.status)) {
        setSnapshot(null);
        setConfig(null);
        setReason('');
        setNotice(null);
        setReloadRequired(false);
      } else {
        setReloadRequired(!(failure instanceof AssessmentRequestError) || failure.status === 409);
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-3 rounded-xl border border-[var(--staff-line,#cbd5e1)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={heading} tabIndex={-1} className="font-semibold">Pembobotan saat koreksi</h3>
        <button type="button" ref={trigger} aria-expanded={visible} className={programButton}
          disabled={saving} onClick={visible ? close : load}>
          {visible ? 'Tutup editor bobot' : 'Ubah bobot'}
        </button>
      </div>
      {notice && <p role="status" className="text-sm font-semibold">{notice}</p>}
      {visible && <>
        <p className="break-words text-sm font-semibold">{sessionTitle}</p>
        <p className="text-sm">Bobot berlaku untuk seluruh peserta dalam sesi ini. Nilai jawaban yang sudah dikoreksi langsung dihitung ulang sebelum sinkron ke Gradebook.</p>
        {snapshot?.kktp?.value != null && <p className="text-sm font-medium">
          {snapshot.kktp.provenance === 'module' ? 'KKTP modul'
            : snapshot.kktp.provenance === 'config' ? 'KKTP mapel' : 'KKTP bawaan'} {snapshot.kktp.value}
        </p>}
        {snapshot?.makeupKktp && (
          <div className="space-y-1 text-sm">
            {snapshot.makeupKktp.thresholds.length > 0 && <p>
              <strong>KKTP tersimpan untuk perbaikan nilai {snapshot.makeupKktp.thresholds.join(', ')}</strong>
              {' · nilai akhir mengikuti KKTP yang tercatat untuk masing-masing peserta.'}
            </p>}
            {snapshot.makeupKktp.missingCount > 0 && <p>
              KKTP tersimpan belum lengkap untuk {snapshot.makeupKktp.missingCount} peserta. Periksa rincian peserta.
            </p>}
          </div>
        )}
        {loading && <p role="status" className="text-sm">Memuat bobot sesi…</p>}
        {error && <p role="alert" className="rounded-lg bg-amber-50 p-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">{error}</p>}
        {((error && !snapshot) || reloadRequired) && !loading && (
          <button type="button" className={programButton} onClick={load}>Muat ulang bobot</button>
        )}
        {snapshot && config && allocation && (
          <form onSubmit={save}>
            <fieldset disabled={saving || reloadRequired} className="min-w-0 space-y-3">
              <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                <AssessmentWeightPanel config={config} mixed={hasEssay && hasObjective} allocation={allocation}
                  setMaximum={(maximum) => setConfig({ ...config, maximum })}
                  setMode={(mode) => setConfig(mode === 'auto'
                    ? { mode, maximum: config.maximum, locked: {} }
                    : { mode, maximum: config.maximum, essayPercent: hasEssay ? (hasObjective ? 50 : 100) : 0,
                        objectivePercent: hasObjective ? (hasEssay ? 50 : 100) : 0 })}
                  setGroupPercent={(group, value) => {
                    if (config.mode === 'groups') setConfig({ ...config, [group === 'essay' ? 'essayPercent' : 'objectivePercent']: value });
                  }} />
                <ol className="max-h-72 min-w-0 space-y-2 overflow-y-auto rounded-xl border border-[var(--staff-line,#cbd5e1)] p-3">
                  {snapshot.questions.map(({ id, type, points }, index) => (
                    <li key={id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                      <div>
                        <p className="font-semibold">Soal {index + 1} · {labels[type] ?? type}</p>
                        <p>{point(points)} → {allocation.ok ? point(allocation.points[id]!) : '—'} poin</p>
                      </div>
                      {config.mode === 'auto' && <input aria-label={`Bobot soal ${index + 1}`}
                        className={assessmentWeightField + ' w-28'} type="number" min={0.01} max={100} step={0.01}
                        placeholder="Otomatis" value={config.locked[id] ?? ''} onChange={(event) => {
                          const locked = { ...config.locked };
                          if (event.currentTarget.value) locked[id] = event.currentTarget.valueAsNumber;
                          else delete locked[id];
                          setConfig({ ...config, locked });
                        }} />}
                    </li>
                  ))}
                </ol>
              </div>
              <label className="grid gap-1 text-sm font-semibold">Alasan perubahan
                <textarea value={reason} onChange={(event) => setReason(event.currentTarget.value)} required
                  minLength={5} maxLength={500} rows={2} className={assessmentWeightField + ' w-full py-2'} />
              </label>
              <button type="submit" className={programPrimary} disabled={!hasChanges || reason.trim().length < 5 || saving}>
                {saving ? 'Menghitung ulang…' : 'Simpan bobot dan hitung ulang'}
              </button>
            </fieldset>
          </form>
        )}
      </>}
    </section>
  );
}
