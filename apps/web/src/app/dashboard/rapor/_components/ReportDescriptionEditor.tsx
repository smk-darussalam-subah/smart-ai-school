'use client';

import { useEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { readReportDescriptions, saveReportDescription } from '../actions';

type Source = { moduleId: string; version: string; objectiveIndex: number };
type Option = Source & { title: string; text: string };
type Subject = { subject: string; score: number; saved: { text: string; source: Source | null } | null; options: Option[] };
export type DescriptionOptions = { updatedAt: string; subjects: Subject[] };
const scoreFormat = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });
const optionKey = (source: Source) => source.moduleId + ':' + source.objectiveIndex;

export default function ReportDescriptionEditor({ reportId, version, onSaved }: {
  reportId: string; version: string; onSaved: () => void;
}) {
  const [data, setData] = useState<DescriptionOptions | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState('');
  const [pendingSubject, setPendingSubject] = useState<string | null>(null);
  const subjectSelect = useRef<HTMLSelectElement>(null);
  const editor = useRef<HTMLFormElement>(null);
  useEffect(() => {
    let active = true;
    setData(null);
    setPendingSubject(null);
    setError('');
    readReportDescriptions(reportId).then(result => {
      if (!active) return;
      if (!result.success) return setError(result.error);
      if (result.data.updatedAt !== version) return setError('Versi rapor berubah. Tutup detail lalu buka kembali.');
      setSelected(result.data.subjects[0]?.subject ?? '');
      setData(result.data);
    }).catch(() => { if (active) setError('Editor belum dapat dimuat.'); });
    return () => { active = false; };
  }, [reportId, revision, version]);
  const subject = data?.subjects.find(item => item.subject === selected);
  return <section className="space-y-3 rounded-xl border border-border p-4" aria-label="Editor deskripsi">
    <h3 className="text-sm font-semibold">Deskripsi capaian Guru Mapel</h3>
    {!data && (error ? <div className="space-y-2"><p role="alert" className="text-sm text-destructive">{error}</p>
      <Button type="button" variant="outline" className="min-h-11" onClick={() => setRevision(value => value + 1)}>Periksa kembali akses</Button>
    </div> : <p role="status" className="text-sm text-muted-foreground">Memuat mapel dan Modul Ajar…</p>)}
    {data && <div className="space-y-2">
      <Label htmlFor="description-subject">Mata pelajaran</Label>
      <select ref={subjectSelect} id="description-subject" className="min-h-11 w-full rounded-md border border-input bg-background px-3 text-foreground"
        value={selected} onChange={event => {
          const next = event.target.value;
          if (editor.current?.dataset.dirty === 'true') setPendingSubject(next);
          else setSelected(next);
        }}>
        {data.subjects.map(item => <option key={item.subject}>{item.subject}</option>)}
      </select>
    </div>}
    {data && subject && <DescriptionForm key={subject.subject} reportId={reportId} version={data.updatedAt} subject={subject}
      formRef={editor} onSaved={onSaved} onAccessLost={message => { setData(null); setError(message); }} />}
    <ConfirmDialog
      open={Boolean(data && pendingSubject)}
      onOpenChange={open => { if (!open) setPendingSubject(null); }}
      title="Buang perubahan deskripsi?"
      description="Perubahan yang belum disimpan akan dibuang saat Anda pindah mata pelajaran."
      confirmLabel="Pindah mata pelajaran"
      restoreFocus={() => subjectSelect.current?.focus()}
      onConfirm={() => { if (pendingSubject) setSelected(pendingSubject); }}
    />
  </section>;
}

function DescriptionForm({ reportId, version, subject, onSaved, onAccessLost, formRef }: {
  reportId: string; version: string; subject: Subject; onSaved: () => void; onAccessLost: (message: string) => void;
  formRef: RefObject<HTMLFormElement | null>;
}) {
  const [text, setText] = useState(subject.saved?.text ?? '');
  const [reason, setReason] = useState('');
  const [source, setSource] = useState<Source | null>(subject.saved?.source ?? null);
  const [optionId, setOptionId] = useState('');
  const [pendingOption, setPendingOption] = useState<Option | null>(null);
  const suggestionButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const option = subject.options.find(item => optionKey(item) === optionId);
  const dirty = text !== (subject.saved?.text ?? '') || reason.length > 0 || source !== (subject.saved?.source ?? null);
  const applySuggestion = ({ moduleId, version: moduleVersion, objectiveIndex, text: suggestion }: Option) => {
    setText(suggestion);
    setSource({ moduleId, version: moduleVersion, objectiveIndex });
  };
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || stale) return;
    setBusy(true);
    setError('');
    try {
      const result = await saveReportDescription(reportId, {
        subject: subject.subject, text: text.trim(), reason: reason.trim(), expectedUpdatedAt: version, source,
      });
      if (result.success) { onSaved(); return; }
      if (result.status === 401 || result.status === 403 || result.status === 404) {
        onAccessLost(result.error);
        return;
      }
      if (result.status === 409) setStale(true);
      setError(result.error);
    } catch {
      setError('Penyimpanan belum dapat dikonfirmasi. Buka ulang detail rapor untuk memeriksa hasilnya.');
      setStale(true);
    } finally { setBusy(false); }
  };
  return <form ref={formRef} data-dirty={dirty} className="space-y-3" onSubmit={save}>
    <p className="text-sm"><strong>Nilai akhir {scoreFormat.format(subject.score)}</strong>
      <span className="ml-2 text-muted-foreground">Perubahan nilai dilakukan di Gradebook.</span></p>
    {subject.options.length > 0 ? <div className="space-y-2">
      <Label htmlFor="description-source">Saran dari Modul Ajar yang disetujui</Label>
      <select id="description-source" className="min-h-11 w-full rounded-md border border-input bg-background px-3 text-foreground"
        disabled={busy || stale} value={optionId} onChange={event => setOptionId(event.target.value)}>
        <option value="">Pilih tujuan pembelajaran</option>
        {subject.options.map(item => <option key={optionKey(item)} value={optionKey(item)}>
          {item.title} · TP {item.objectiveIndex + 1} · {item.text.slice(0, 70)}
        </option>)}
      </select>
      {option && <div className="space-y-2 rounded-md border bg-muted/30 p-3">
        <p className="text-sm font-semibold">{option.title} · TP {option.objectiveIndex + 1}</p>
        <p className="whitespace-pre-wrap break-words text-sm">{option.text}</p>
        <Button ref={suggestionButton} type="button" variant="outline" className="min-h-11" disabled={busy || stale} onClick={() => {
          if (text.trim() && text !== option.text) setPendingOption(option);
          else applySuggestion(option);
        }}>Gunakan saran</Button>
      </div>}
    </div> : <p className="text-sm text-muted-foreground">Belum ada tujuan pembelajaran yang cocok. Tulis deskripsi sesuai bukti capaian siswa.</p>}
    {source && <div className="flex flex-wrap items-center gap-2">
      <p className="text-sm text-muted-foreground">Rujukan Modul Ajar · TP {source.objectiveIndex + 1}</p>
      <Button type="button" variant="ghost" className="min-h-11" disabled={busy || stale} onClick={() => setSource(null)}>Lepas rujukan</Button>
    </div>}
    <div className="space-y-2">
      <Label htmlFor="report-description">Deskripsi capaian</Label>
      <Textarea id="report-description" rows={4} required maxLength={1000} value={text} disabled={busy || stale} onChange={event => setText(event.target.value)} />
    </div>
    <div className="space-y-2">
      <Label htmlFor="report-description-reason">Alasan penyimpanan atau perubahan</Label>
      <Textarea id="report-description-reason" rows={2} required minLength={3} maxLength={500} value={reason}
        disabled={busy || stale} onChange={event => setReason(event.target.value)} />
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}{stale && ' Tutup detail dan buka kembali untuk memeriksa versi terbaru.'}</p>}
    <Button className="min-h-11" type="submit" disabled={busy || stale || !text.trim() || reason.trim().length < 3}>
      {busy ? 'Menyimpan…' : 'Simpan deskripsi'}
    </Button>
    <ConfirmDialog
      open={Boolean(pendingOption)}
      onOpenChange={open => { if (!open) setPendingOption(null); }}
      title="Ganti isian deskripsi?"
      description="Teks deskripsi akan diganti dengan saran dari Modul Ajar. Anda masih dapat menyuntingnya sebelum menyimpan."
      confirmLabel="Ganti dengan saran"
      restoreFocus={() => suggestionButton.current?.focus()}
      onConfirm={() => { if (pendingOption) applySuggestion(pendingOption); }}
    />
  </form>;
}
