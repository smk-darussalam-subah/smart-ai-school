'use client';

import { CheckCircle2, TriangleAlert } from 'lucide-react';
import { allocateAssessmentWeights, type AssessmentWeightConfig } from '@smk/types';

type Props = {
  config: AssessmentWeightConfig;
  setMode: (mode: AssessmentWeightConfig['mode']) => void;
  setMaximum: (value: number) => void;
  setGroupPercent: (group: 'objective' | 'essay', value: number) => void;
  mixed: boolean;
  allocation: ReturnType<typeof allocateAssessmentWeights>;
};
export const assessmentWeightField = 'min-h-11 rounded-lg border border-[var(--staff-line,#cbd5e1)] bg-[var(--staff-panel,#fff)] px-2 py-1 text-[var(--staff-text,#0f172a)]';
export const formatAssessmentPoints = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 2 });

export default function AssessmentWeightPanel({ config, setMode, setMaximum, setGroupPercent, mixed, allocation }: Props) {
  const hours = formatAssessmentPoints;
  return <aside aria-label="Konfigurasi bobot" className="min-w-0 space-y-3 rounded-xl border border-[var(--staff-line,#cbd5e1)] bg-[var(--staff-panel,#fff)] p-3 text-[var(--staff-text,#0f172a)]">
    <h3 className="font-semibold">Konfigurasi bobot</h3>
    <label className="grid gap-1 text-sm">Nilai maksimum
      <input className={assessmentWeightField} type="number" min={1} max={1000} step="0.01"
        value={Number.isNaN(config.maximum) ? '' : config.maximum} onChange={event => setMaximum(event.currentTarget.valueAsNumber)} />
    </label>
    <label className="grid gap-1 text-sm">Pembagian bobot
      <select className={assessmentWeightField} value={config.mode} onChange={event => setMode(event.currentTarget.value === 'groups' ? 'groups' : 'auto')}>
        <option value="auto">Otomatis dengan kunci per soal</option>
        <option value="groups">Persentase per jenis soal</option>
      </select>
    </label>
    {config.mode === 'groups' && mixed && <div className="grid grid-cols-2 gap-2">
      <label className="grid min-w-0 gap-1 text-sm">Objektif (%)
        <input className={assessmentWeightField + ' w-full'} type="number" min={0} max={100} step="0.01"
          value={Number.isNaN(config.objectivePercent) ? '' : config.objectivePercent}
          onChange={event => setGroupPercent('objective', event.currentTarget.valueAsNumber)} />
      </label>
      <label className="grid min-w-0 gap-1 text-sm">Esai (%)
        <input className={assessmentWeightField + ' w-full'} type="number" min={0} max={100} step="0.01"
          value={Number.isNaN(config.essayPercent) ? '' : config.essayPercent}
          onChange={event => setGroupPercent('essay', event.currentTarget.valueAsNumber)} />
      </label>
    </div>}
    <p className="text-sm text-[var(--staff-muted,#475569)]">{config.mode === 'auto'
      ? 'Kosongkan bobot kunci agar sisa poin dibagi otomatis.' : 'Objektif mencakup PG, benar/salah dan menjodohkan.'}</p>
    <div role="status" aria-live="polite">
      {allocation.ok ? <div className="space-y-1">
        <p className="flex items-center gap-2 font-semibold text-emerald-800 dark:text-emerald-300"><CheckCircle2 className="size-4" aria-hidden />
          Total cocok · {hours.format(allocation.total)} / {hours.format(config.maximum)}
        </p>
        <p className="text-sm">Objektif {hours.format(allocation.objectiveTotal)} poin · Esai {hours.format(allocation.essayTotal)} poin</p>
        {config.maximum !== 100 && <p className="text-sm text-[var(--staff-muted,#475569)]">Gradebook menormalkan hasil ke skala 0–100.</p>}
      </div> : <p className="flex items-start gap-2 rounded-lg bg-amber-50 p-2 text-sm text-amber-950 dark:bg-amber-950 dark:text-amber-100">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{allocation.message}
      </p>}
    </div>
  </aside>;
}

