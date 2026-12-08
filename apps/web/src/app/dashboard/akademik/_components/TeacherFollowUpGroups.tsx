'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { type FollowUpCursor, type FollowUpPage, followUpGroupKey, followUpLabel,
  followUpMeta, followUpName, followUpQuery, followUpRowKey, followUpTone, groupFollowUps } from '../../ujian/exam-follow-up-ui';
import { examDate, examTime } from '../../ujian/ExamScheduleList';

const control = 'min-h-11 rounded-lg border border-[var(--staff-line)] px-3 py-2 text-sm font-semibold';
const muted = 'text-sm text-[var(--staff-muted)]';
const statuses = { all: 'Semua kategori', absence: 'Susulan penuh', improvement: 'Perbaikan resmi', continuation: 'Lanjutan' } as const;

export type TeacherGroupFilters = { category: keyof typeof statuses; className: string };

const wibDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' });

export default function TeacherFollowUpGroups({ onInspect, origins, classes = [], filters, onFilters }: {
  onInspect: (id: string) => void; origins: readonly string[]; classes?: readonly string[];
  filters: TeacherGroupFilters; onFilters: (filters: TeacherGroupFilters) => void;
}) {
  const { category, className } = filters;
  const [cursor, setCursor] = useState<FollowUpCursor | null>(null);
  const [page, setPage] = useState<FollowUpPage | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);

  useEffect(() => {
    const request = new AbortController();
    const params = new URLSearchParams(followUpQuery(cursor));
    if (category !== 'all') params.set('choice', category);
    if (className) params.set('className', className);
    fetch('/api/backend/exam-schedule/teacher-follow-up-groups?' + params, {
      cache: 'no-store', signal: request.signal,
    }).then(async response => {
      if (response.redirected || !response.ok) throw new Error();
      const result: FollowUpPage = await response.json();
      if (!request.signal.aborted) setPage(result);
    }).catch(() => {
      if (request.signal.aborted) return;
      setPage(null);
      setError('Kelompok belum dapat dimuat. Periksa penugasan atau coba lagi.');
    });
    return () => request.abort();
  }, [cursor, reload, category, className]);

  function goTo(after: FollowUpCursor | null) {
    setPage(null); setError(''); setCursor(after); setReload(current => current + 1);
  }

  const groups = groupFollowUps(page?.rows ?? [],
    row => followUpGroupKey(row) + '/' + (row.schedule?.sessionId ?? 'menunggu'))
    .sort(([a], [b]) => (a?.schedule?.opensAt ?? '\uffff').localeCompare(b?.schedule?.opensAt ?? '\uffff'));
  const classOptions = [...new Set([...classes, ...(page?.rows.map(row => row.className) ?? []), className].filter(Boolean))].sort();
  return <section aria-labelledby="teacher-follow-up-groups" className="space-y-3">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h3 id="teacher-follow-up-groups" className="text-xl font-bold">Tindak lanjut mapel saya</h3>
        <p className={muted}>Lihat peserta dan jadwal dari rombel serta mapel yang Anda ampu.</p></div>
      <button type="button" className={control} onClick={() => goTo(null)}>Perbarui kelompok</button>
    </div>
    <div className="overflow-hidden rounded-xl border border-[var(--staff-line)] bg-[var(--staff-panel)]">
      <div role="group" aria-label="Kategori kelompok" className="flex flex-wrap gap-2 border-b border-[var(--staff-line)] p-3">
        {(Object.entries(statuses) as [keyof typeof statuses, string][]).map(([key, label]) =>
          <button key={key} type="button" aria-pressed={category === key}
            className={control + (category === key ? ' bg-[var(--staff-inset)] font-bold' : '')} onClick={() => { if (category !== key) { onFilters({ ...filters, category: key }); goTo(null); } }}>{label}</button>)}
      </div>
      <label className="grid gap-1 p-3 text-sm font-semibold sm:max-w-xs">Rombel
        <select aria-label="Rombel" className={control + ' bg-[var(--staff-panel)]'} value={className}
          onChange={event => { onFilters({ ...filters, className: event.target.value }); goTo(null); }}>
          <option value="">Semua rombel</option>
          {classOptions.map(option => <option key={option}>{option}</option>)}
        </select>
      </label>
      {error ? <p role="alert" className="p-4 text-sm">{error}</p>
        : !page ? <p role="status" className="p-4 text-sm">Memuat kelompok…</p>
        : !groups.length ? <p role="status" className={'p-4 ' + muted}>Belum ada kelompok pada halaman ini untuk filter yang dipilih.</p>
        : <ul className="divide-y divide-[var(--staff-line)]">{groups.map(group => {
          const row = group[0]!;
          const schedule = row.schedule;
          return <li className="space-y-3 p-4" key={followUpGroupKey(row) + '/' + (schedule?.sessionId ?? 'menunggu')}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <span className={'inline-flex rounded-md px-2 py-1 text-xs font-bold ' + followUpTone[row.choice]}>{followUpLabel[row.choice]}</span>
                <h4 className="mt-1 break-words font-bold">{followUpName(row)}</h4>
                <p className={muted}>{followUpMeta(row)} · {group.length} peserta pada halaman ini</p>
              </div>
              {schedule?.publishedAt
                ? <Link className={control + ' inline-flex items-center'} href={{ pathname: '/dashboard/ujian',
                  query: { tanggal: wibDay.format(new Date(schedule.opensAt)) } }}>Lihat jadwal ujian</Link>
                : origins.includes(row.sessionId) && <button type="button" className={control} onClick={() => onInspect(row.sessionId)}>Tinjau ujian asal</button>}
            </div>
            {schedule && <p className={'break-words ' + muted}>
              {schedule.publishedAt ? 'Terbit' : 'Draf'} · {schedule.room} · {examDate.format(new Date(schedule.opensAt))}
              {' · '}{examTime.format(new Date(schedule.opensAt))}–{examTime.format(new Date(schedule.closesAt))} WIB
            </p>}
            <details className="rounded-lg border border-[var(--staff-line)]">
              <summary className="min-h-11 cursor-pointer px-3 py-3 text-sm font-semibold">Lihat peserta</summary>
              <ul className="space-y-1 border-t border-[var(--staff-line)] px-3 py-2 text-sm">{group.map(member =>
                <li className="break-words" key={followUpRowKey(member)}>{member.name}</li>)}</ul>
            </details>
          </li>;
        })}</ul>}
    </div>
    <div className="flex flex-wrap gap-2">
      {cursor && <button type="button" className={control} onClick={() => goTo(null)}>Halaman awal</button>}
      {page?.next && <button type="button" className={control} onClick={() => goTo(page.next)}>Halaman berikutnya</button>}
    </div>
  </section>;
}
