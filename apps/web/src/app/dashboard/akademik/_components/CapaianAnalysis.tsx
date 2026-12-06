'use client';

import React, { useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { CAPAIAN_LEVELS, capaianDistribution, capaianMean, formatMean, type TeacherCapaianGroup } from '@/lib/teacher-capaian';

const bars = ['#106849', '#177a77', '#8a4c04', '#a83649', '#52647a'];
const percentFormat = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1, style: 'percent' });
const percentText = (value: number | null) => value === null ? '—' : percentFormat.format(value / 100);

export default function CapaianAnalysis({ groups, subjects, values, onRoom, onBand, onMissing, descriptionSummary }: {
  groups: TeacherCapaianGroup[];
  subjects: string[];
  values: (subject: string, classId?: string) => (number | null)[];
  onRoom: (subject: string, classId: string) => void;
  onBand: (subject: string, band: number) => void;
  onMissing: () => void;
  descriptionSummary: { missing: number; total: number } | null;
}) {
  const [compare, setCompare] = useState('');
  const selected = subjects.includes(compare) ? compare : subjects[0];
  const data = useMemo(() => subjects.map(subject => {
    const scores = values(subject);
    return { subject, total: scores.length, distribution: capaianDistribution(scores) };
  }), [subjects, values]);
  if (!selected) return <p className="rounded-lg border bg-card p-4 text-sm">Belum ada mapel dalam cakupan ini.</p>;

  return <section aria-label="Analisis capaian" className="space-y-4">
    <h2 className="text-xl font-bold tracking-tight">Analisis capaian</h2>
    <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
        <h3 className="font-semibold">Rata-rata per rombel</h3>
        <label className="grid gap-1 text-sm">Mapel pembanding
          <select aria-label="Mapel pembanding" className="min-h-11 w-full rounded-md border bg-background px-3" value={selected}
            onChange={event => setCompare(event.target.value)}>
            {subjects.map(subject => <option key={subject}>{subject}</option>)}
          </select>
        </label>
        <div className="divide-y">
          {groups.filter(group => group.subjects.includes(selected)).map(group => {
            const mean = capaianMean(values(selected, group.id));
            return <button key={group.id} type="button" onClick={() => onRoom(selected, group.id)}
              className="grid min-h-11 w-full grid-cols-[minmax(4rem,1fr)_minmax(0,1.6fr)_auto] items-center gap-2 rounded-sm px-1 py-2 text-left text-sm hover:bg-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
              <strong className="break-words font-medium">{group.name}</strong>
              <span aria-hidden="true" className="h-3 overflow-hidden rounded-full bg-muted">
                <span className="block h-full rounded-full bg-emerald-700 dark:bg-emerald-400" style={{ width: `${mean.score ?? 0}%` }} />
              </span>
              <span className="text-right tabular-nums"><b>{formatMean(mean.score)}</b>
                <span className="block text-xs text-muted-foreground">{mean.count} nilai</span>
              </span>
            </button>;
          })}
        </div>
        <p className="rounded-md bg-muted px-3 py-2.5 text-sm text-muted-foreground">
          Rata-rata cakupan <strong className="text-foreground">{formatMean(capaianMean(values(selected)).score)}</strong> pada skala 0–100.
        </p>
      </section>
      <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4">
        <div><h3 className="font-semibold">Distribusi Predikat</h3>
          <p className="mt-1 text-sm text-muted-foreground">Persentase memakai jumlah siswa pada tiap mapel, termasuk yang belum memiliki nilai. Angka dibulatkan hingga satu desimal.</p></div>
        <div className="divide-y">
        {data.map(({ subject, total, distribution }) => <section key={subject} aria-label={subject} className="space-y-2 py-3 first:pt-0 last:pb-0">
          <div className="flex items-start justify-between gap-3">
            <h4 className="min-w-0 break-words text-sm font-semibold">{subject}</h4>
            <span className="shrink-0 text-xs text-muted-foreground">{total} siswa</span>
          </div>
          <div className="flex h-7 overflow-hidden rounded-md bg-muted" aria-hidden="true">
            {distribution.map(({ label, percent }, index) => percent ? <span key={label}
              className="flex min-w-0 items-center justify-center overflow-hidden text-xs font-semibold text-white"
              style={{ width: `${percent}%`, backgroundColor: bars[index] }}>
              {percent >= 18 ? percentText(percent) : ''}
            </span> : null)}
          </div>
          {total > 0 && <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-hidden="true">
            {distribution.map((item, index) => item.count > 0 && (
              <span key={item.label} className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-sm" style={{ backgroundColor: bars[index] }} />
                {item.label} <span className="tabular-nums">{item.count} · <strong className="text-foreground">{percentText(item.percent)}</strong></span>
              </span>
            ))}
          </div>}
        </section>)}
        </div>
        <div className="overflow-x-auto rounded-lg border focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
          role="region" aria-label="Tabel distribusi predikat" tabIndex={0}>
          <table className="w-full border-collapse text-sm">
            <caption className="sr-only">Jumlah siswa dan persentase per predikat</caption>
            <thead className="bg-muted"><tr className="border-b"><th scope="col" className="sticky left-0 bg-muted p-2 text-left">Predikat</th>
              {data.map(({ subject }) => <th scope="col" key={subject} className="min-w-24 p-2 text-right">{subject}</th>)}
            </tr></thead>
            <tbody>{CAPAIAN_LEVELS.map((label, band) => <tr key={label} className="border-b last:border-0">
              <th scope="row" className="sticky left-0 bg-card p-2 text-left font-medium">
                <span className="mr-1.5 inline-block h-2 w-2 rounded-sm" style={{ backgroundColor: bars[band] }} aria-hidden="true" />{label}
              </th>
              {data.map(({ subject, distribution }) => {
                const { count, percent } = distribution[band] ?? { count: 0, percent: null };
                return <td key={subject} className="text-right">
                  <Button variant="ghost" type="button" disabled={!count} className="min-h-11 gap-2 whitespace-nowrap px-2 tabular-nums disabled:opacity-100"
                    aria-label={`${label}, ${subject}, ${count} siswa, ${percentText(percent)}`} onClick={() => onBand(subject, band)}>
                    <strong>{count}</strong><span className="text-muted-foreground">{percentText(percent)}</span>
                  </Button>
                </td>;
              })}
            </tr>)}</tbody>
          </table>
        </div>
      </section>
    </div>
    {descriptionSummary && <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-card p-4">
      <div><h3 className="font-semibold">{descriptionSummary.missing} deskripsi perlu diisi</h3>
        <p className="text-sm text-muted-foreground">Dari {descriptionSummary.total} nilai yang sudah tersedia.</p></div>
      {descriptionSummary.missing > 0 && <Button type="button" variant="outline" className="min-h-11" onClick={onMissing}>Lihat di rekap</Button>}
    </div>}
  </section>;
}
