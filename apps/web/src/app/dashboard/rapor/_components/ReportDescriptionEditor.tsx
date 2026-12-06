'use client';

import React, { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import {
  buildReportSuggestion, CAPAIAN_LEVELS, capaianBand, descriptionSourceKey, formatCapaian,
  type DescriptionOptions, type DescriptionSubject,
} from '@/lib/teacher-capaian';
import { readReportDescriptions, saveReportDescription } from '../actions';

type SavedDescription = { subject: string; text: string; updatedAt: string };
export default function ReportDescriptionEditor({
  reportId, version, initialSubject, reviewGradebook = false, onSaved, onDirtyChange, onAccessLost, onCancel,
}: {
  reportId: string;
  version: string;
  initialSubject?: string;
  reviewGradebook?: boolean;
  onSaved: (value: SavedDescription) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onAccessLost?: () => void;
  onCancel?: () => void;
}) {
  const [data, setData] = useState<DescriptionOptions | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [selected, setSelected] = useState('');
  const [pendingSubject, setPendingSubject] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const subjectSelect = useRef<HTMLSelectElement>(null);
  const selectionId = useId();
  const accessLost = useRef(onAccessLost);
  useEffect(() => { accessLost.current = onAccessLost; }, [onAccessLost]);
  useEffect(() => {
    let active = true;
    readReportDescriptions(reportId, reviewGradebook).then(result => {
      if (!active) return;
      if (!result.success) {
        setError(result.error);
        if ([401, 403, 404].includes(result.status)) accessLost.current?.();
        return;
      }
      if (retry === 0 && result.data.updatedAt !== version) {
        setError('Draf rapor berubah. Periksa kembali versi terbaru.');
        return;
      }
      const first = initialSubject ?? result.data.subjects[0]?.subject;
      if (!result.data.subjects.some(item => item.subject === first)) {
        setError('Mapel ini tidak tersedia pada draf rapor.');
        return;
      }
      setSelected(first ?? '');
      setData(result.data);
    }).catch(() => { if (active) setError('Editor belum dapat dimuat.'); });
    return () => { active = false; };
  }, [reportId, version, initialSubject, reviewGradebook, retry]);

  const subject = data?.subjects.find(item => item.subject === selected);
  return <section className="space-y-4" aria-label="Editor deskripsi">
    {!data && (error ? <div className="space-y-2">
      <p role="alert" className="text-sm text-destructive">{error}</p>
      <Button variant="outline" onClick={() => { setError(''); setRetry(value => value + 1); }}>Periksa kembali</Button>
    </div> : <p role="status" className="text-sm text-muted-foreground">Memuat Modul Ajar…</p>)}
    {data && !initialSubject && <div className="space-y-2">
      <Label htmlFor={selectionId}>Mata pelajaran</Label>
      <select id={selectionId} ref={subjectSelect} className="min-h-11 w-full rounded-md border border-input bg-background px-3"
        value={selected} onChange={event => {
          if (dirty) setPendingSubject(event.target.value);
          else setSelected(event.target.value);
        }}>
        {data.subjects.map(item => <option key={item.subject}>{item.subject}</option>)}
      </select>
    </div>}
    {subject && data && <DescriptionForm key={subject.subject} initial={{ subject, version: data.updatedAt }} reportId={reportId}
      reviewGradebook={reviewGradebook}
      onSaved={onSaved} onCancel={onCancel} onDirty={value => { setDirty(value); onDirtyChange?.(value); }}
      onAccessLost={message => {
        setData(null); setError(message); setDirty(false); onDirtyChange?.(false); onAccessLost?.();
      }} />}
    <ConfirmDialog open={pendingSubject !== null} onOpenChange={open => { if (!open) setPendingSubject(null); }}
      title="Pindah mata pelajaran?" description="Perubahan yang belum disimpan akan dibuang."
      confirmLabel="Pindah mata pelajaran" restoreFocus={() => subjectSelect.current?.focus()}
      onConfirm={() => { if (pendingSubject) { setSelected(pendingSubject); setDirty(false); } }} />
  </section>;
}

function DescriptionForm({ reportId, initial, reviewGradebook, onSaved, onAccessLost, onDirty, onCancel }: {
  reportId: string; initial: { version: string; subject: DescriptionSubject }; reviewGradebook: boolean;
  onSaved: (value: SavedDescription) => void;
  onAccessLost: (message: string) => void;
  onDirty: (value: boolean) => void;
  onCancel?: () => void;
}) {
  const [{ subject, version }, setSnapshot] = useState(initial);
  const inputId = useId();
  const errorId = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const suggestionButton = useRef<HTMLButtonElement>(null);
  const original = subject.saved?.text ?? '';
  const [text, setText] = useState(original);
  const initialSources = subject.saved?.sources ?? (subject.saved?.source ? [subject.saved.source] : []);
  const availableSources = initialSources.filter(item => subject.options.some(option =>
    descriptionSourceKey(option) === descriptionSourceKey(item) && option.version === item.version));
  const [sources, setSources] = useState(() => new Set(availableSources.map(descriptionSourceKey)));
  const [useEvidence, setUseEvidence] = useState(false);
  const [suggestion, setSuggestion] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [compared, setCompared] = useState(false);
  const gradeChanged = subject.gradebook != null && subject.gradebook.score !== subject.score;
  const evidence = subject.gradebook?.components.filter(item => item.type === 'praktik' || item.type === 'sikap') ?? [];
  const chosen = subject.options.filter(item => sources.has(descriptionSourceKey(item)));
  const allSelected = subject.options.length > 0 && subject.options.every(item => sources.has(descriptionSourceKey(item)));
  const modules = new Map<string, DescriptionSubject['options']>();
  for (const option of subject.options) {
    const items = modules.get(option.moduleId);
    if (items) items.push(option);
    else modules.set(option.moduleId, [option]);
  }
  const readOnly = busy || stale || gradeChanged;
  const changed = (value: string, selection: Set<string>) => {
    setText(value); setSources(selection);
    onDirty(value !== original || selection.size !== initialSources.length ||
      initialSources.some(item => !selection.has(descriptionSourceKey(item))));
  };
  const apply = (value: string) => {
    changed(value, sources);
    textarea.current?.focus();
  };
  const refresh = async () => {
    setBusy(true); setError('');
    try {
      const result = await readReportDescriptions(reportId, reviewGradebook);
      if (!result.success) {
        if ([401, 403, 404].includes(result.status)) onAccessLost(result.error);
        else setError(result.error);
        return;
      }
      const latest = result.data.subjects.find(item => item.subject === subject.subject);
      if (!latest) { onAccessLost('Mapel tidak lagi tersedia pada draf rapor.'); return; }
      const unchanged = new Set(latest.options.filter(item => chosen.some(previous =>
        descriptionSourceKey(previous) === descriptionSourceKey(item) && previous.version === item.version))
        .map(descriptionSourceKey));
      setSnapshot({ subject: latest, version: result.data.updatedAt });
      setSources(unchanged);
      setUseEvidence(false);
      setStale(false);
      setCompared(true);
      onDirty(true);
    } catch {
      setError('Versi terbaru belum dapat dimuat.');
    } finally {
      setBusy(false);
    }
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (readOnly || !text.trim()) return;
    setBusy(true); setError('');
    try {
      const result = await saveReportDescription(reportId, {
        subject: subject.subject, text: text.trim(), expectedUpdatedAt: version,
        ...(subject.gradebook ? { expectedGradeRevision: subject.gradebook.revision } : {}),
        sources: chosen.map(({ moduleId, version: revision, objectiveIndex, kind }) => ({
          moduleId, version: revision, objectiveIndex, ...(kind ? { kind } : {}),
        })),
      });
      if (result.success) {
        onDirty(false);
        onSaved({ subject: subject.subject, text: text.trim(), updatedAt: result.data.updatedAt });
      } else if ([401, 403, 404].includes(result.status)) {
        onAccessLost(result.error);
      } else {
        if (result.status === 409) setStale(true);
        setError(result.error);
      }
    } catch {
      setStale(true);
      setError('Penyimpanan belum dapat dikonfirmasi. Periksa kembali draf sebelum mencoba lagi.');
    } finally {
      setBusy(false);
    }
  };
  return <form className="space-y-4" onSubmit={save}>
    <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3 rounded-lg bg-muted p-3 sm:p-4">
      <div className="min-w-0 space-y-1"><p className="break-words font-semibold leading-snug">{subject.subject}</p>
        <p className="text-xs text-muted-foreground">Nilai akhir pada draf rapor</p></div>
      <div className="grid justify-items-end gap-1"><strong className="text-3xl leading-none tabular-nums">{formatCapaian(subject.score)}</strong>
        <span className="max-w-24 rounded-md bg-background px-2 py-1 text-center text-xs font-semibold leading-tight">
          {CAPAIAN_LEVELS[capaianBand(subject.score)]}</span></div>
    </div>
    {gradeChanged && <p role="alert" className="rounded-md bg-muted p-3 text-sm">
      Nilai Gradebook {formatCapaian(subject.gradebook!.score)} berbeda dari draf rapor. Minta Wali Kelas memperbarui draf sebelum menyimpan.
    </p>}
    {compared && <div role="status" className="space-y-1 rounded-md border bg-muted p-3 text-sm">
      <strong>Deskripsi pada versi terbaru</strong>
      <p className="break-words">{subject.saved?.text || 'Belum ada deskripsi yang disimpan.'}</p>
      <p className="text-muted-foreground">Isian Anda masih ada di editor. Periksa teks dan rujukan sebelum menyimpan.</p>
    </div>}
    <div className="grid items-start gap-3.5 lg:grid-cols-[minmax(0,1fr)_14rem]">
        {subject.options.length > 0 ? <fieldset className="min-w-0 rounded-lg border bg-card px-3 pb-3 pt-2 lg:col-start-1" disabled={readOnly}>
          <legend className="px-1 text-sm font-semibold">Tujuan dan capaian dari Modul Ajar</legend>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm text-muted-foreground" aria-live="polite">{chosen.length} dari {subject.options.length} rujukan dipilih</p>
            <Button type="button" variant="outline" className="min-h-11"
              onClick={() => changed(text, new Set(allSelected ? [] : subject.options.map(descriptionSourceKey)))}>
              {allSelected ? 'Kosongkan pilihan' : 'Pilih semua'}
            </Button>
          </div>
          <div className="mt-2 max-h-60 divide-y overflow-y-auto">
            {[...modules].map(([id, items]) => <div key={id} className="py-1.5">
              <p className="mb-0.5 break-words text-xs font-semibold text-muted-foreground">{items[0]?.title}</p>
              <div className="divide-y">
                {items.map(item => {
                  const key = descriptionSourceKey(item);
                  return <label key={key} className="flex min-h-11 cursor-pointer items-start gap-2.5 rounded-sm px-1 py-2.5 text-sm hover:bg-muted">
                    <input type="checkbox" className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-700" checked={sources.has(key)}
                      onChange={event => {
                        const next = new Set(sources);
                        if (event.target.checked) next.add(key); else next.delete(key);
                        changed(text, next);
                      }} />
                    <span className="min-w-0 break-words"><b>{item.kind === 'cp' ? 'CP' : `TP ${item.objectiveIndex + 1}`}</b> {item.text}</span>
                  </label>;
                })}
              </div>
            </div>)}
          </div>
          {initialSources.length !== availableSources.length &&
            <p className="pt-2 text-sm text-muted-foreground">Sebagian rujukan lama berubah atau sudah tidak tersedia. Pilih kembali rujukan yang sesuai.</p>}
        </fieldset> : <p className="text-sm text-muted-foreground">Belum ada TP atau CP yang tersedia. Saran dapat disusun dari nilai akhir.</p>}
        <aside className="self-start rounded-lg border bg-muted p-3 text-sm lg:col-start-2 lg:row-start-1 lg:row-span-2">
          <h3 className="font-semibold">Dasar deskripsi</h3>
          <p className="mt-1 text-xs text-muted-foreground">Saran memakai nilai akhir yang tersimpan.</p>
          {evidence.length > 0 && <label className="mt-1 flex min-h-11 items-center gap-2">
            <input type="checkbox" className="h-4 w-4 shrink-0 accent-emerald-700" checked={useEvidence} disabled={readOnly}
              onChange={event => setUseEvidence(event.target.checked)} /> Sertakan nilai praktik atau sikap
          </label>}
          {useEvidence && <dl className="divide-y border-t text-xs">
            {evidence.map(item => <div key={item.type} className="flex justify-between gap-2 py-2">
              <dt className="text-muted-foreground">{item.type === 'praktik' ? 'Praktik' : 'Sikap'} · {item.count} nilai</dt>
              <dd className="shrink-0 font-semibold tabular-nums">{formatCapaian(item.score)}</dd>
            </div>)}
          </dl>}
        </aside>
        <div className="space-y-2 lg:col-start-1">
          <div className="flex flex-wrap items-center justify-between gap-2"><Label htmlFor={inputId}>Deskripsi di rapor</Label>
            <Button type="button" ref={suggestionButton} variant="outline" disabled={readOnly} className="min-h-11 gap-2"
              onClick={() => {
                const next = buildReportSuggestion(subject.subject, subject.score, chosen.map(item => item.text), useEvidence ? evidence : []);
                if (text.trim() && next !== text) setSuggestion(next); else apply(next);
              }}><Sparkles className="h-4 w-4" aria-hidden="true" />Susun saran</Button></div>
          <Textarea ref={textarea} id={inputId} rows={5} value={text} maxLength={1000} required
            aria-describedby={error ? errorId : undefined} disabled={readOnly} onChange={event => changed(event.target.value, sources)} />
          <p className="text-sm text-muted-foreground">Periksa dan sesuaikan kalimat sebelum menyimpan.</p>
        </div>
    </div>
    {error && <p id={errorId} role="alert" className="text-sm text-destructive">{error}</p>}
    {(stale || gradeChanged) && <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={() => void refresh()}>
      Muat versi terbaru
    </Button>}
    <div className={`flex flex-wrap justify-end gap-2 border-t pt-3 ${reviewGradebook ? 'sticky bottom-0 bg-card pb-3' : ''}`}>
      {onCancel && <Button type="button" variant="outline" className="min-h-11" disabled={busy} onClick={onCancel}>Batal</Button>}
      <Button className="min-h-11 bg-emerald-800 text-white hover:bg-emerald-900 dark:bg-emerald-300 dark:text-emerald-950 dark:hover:bg-emerald-200"
        type="submit" disabled={readOnly || !text.trim()}>{busy ? 'Menyimpan…' : 'Simpan deskripsi'}</Button>
    </div>
    <ConfirmDialog open={suggestion !== null} onOpenChange={open => { if (!open) setSuggestion(null); }}
      title="Gunakan saran baru?" description="Saran akan mengganti isian di editor. Anda masih dapat menyuntingnya sebelum menyimpan."
      confirmLabel="Gunakan saran" restoreFocus={() => suggestionButton.current?.focus()}
      onConfirm={() => { if (suggestion !== null) apply(suggestion); }} />
  </form>;
}
