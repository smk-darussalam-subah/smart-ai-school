'use client';

import { ArrowUpRight, Star } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SCHOOL_GOOGLE_REVIEW_URL } from '@/lib/school-google-profile';

type Question = { id: string; text: string; choices: Array<{ value: string; label: string }> };
type Section = { label: string; questions: Question[] };
type Draft = { answers: Record<string, string>; revision: number; submittedAt: string | null; exemptedAt: string | null;
  testimonial?: { status: string } | null };
const reflectionGutter = 'mx-auto px-4 py-4 sm:px-6 sm:py-6';
const starRatings = ['1', '2', '3', '4', '5'] as const;
const cleanTestimonialConsent = (answers: Record<string, string>) => {
  const { homepageConsent: _consent, homepageNickname: _nickname, homepageClass: _class, ...rest } = answers;
  return rest;
};
export type ReflectionFormData = {
  kind: 'student' | 'parent';
  report: { id: string; studentId: string; studentNameSnapshot: string | null; classNameSnapshot: string | null; academicYear: string;
    semester: number; reflections: Draft[] };
  sections: Section[];
  writing: Array<{ id: string; text: string; help?: string; example?: string }>;
  feedbackSent?: boolean;
  otherChildren?: boolean;
  topics?: string[];
};

export default function ReflectionForm({ data }: { data: ReflectionFormData }) {
  const student = data.kind === 'student';
  const draft = data.report.reflections[0];
  const [answers, setAnswers] = useState(draft?.answers ?? {});
  const [revision, setRevision] = useState(draft?.revision ?? 0);
  const [finished, setFinished] = useState(Boolean(draft?.submittedAt || draft?.exemptedAt));
  const [testimonialStatus, setTestimonialStatus] = useState(draft?.testimonial?.status ?? null);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [attributionDraftWarning, setAttributionDraftWarning] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const focusAnswer = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const firstStar = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const moved = useRef(false);
  const lastPage = data.sections.length + 1;
  const summary = step === lastPage;
  const section = data.sections[step];
  const showParentFeedback = !student && !data.feedbackSent && data.writing.some(item => item.id === 'feedback');
  const offerTestimonial = Boolean(showParentFeedback && answers.feedback?.trim() &&
    (answers.rating === '4' || answers.rating === '5'));
  const testimonialConsent = offerTestimonial && Boolean(answers.homepageConsent);
  const namedTestimonial = testimonialConsent && answers.homepageConsent === 'named';
  const nickname = answers.homepageNickname?.trim() ?? '';
  const reportClass = data.report.classNameSnapshot?.trim();
  const validNickname = /^[\p{L}][\p{L}\p{M}]*(?:[-'’][\p{L}][\p{L}\p{M}]*)*$/u.test(nickname);
  const canSaveAttribution = !namedTestimonial || (answers.homepageClass === reportClass && (!nickname || validNickname));
  const canSubmitAttribution = canSaveAttribution && (!namedTestimonial || validNickname);
  const required = data.sections.flatMap((section, page) => section.questions.map(q => ({ id: q.id, page })))
    .concat(student ? data.writing.map(q => ({ id: q.id, page: data.sections.length })) : []);
  const missing = required.filter(q => !answers[q.id]?.trim());
  const period = new URLSearchParams({ academicYear: data.report.academicYear, semester: String(data.report.semester) });
  const reportLink = `/dashboard/rapor?${period}&studentId=${encodeURIComponent(data.report.studentId)}`;
  const childName = data.report.studentNameSnapshot?.trim().split(/\s+/)[0];

  useEffect(() => { setHydrated(true); }, []);
  useEffect(() => {
    if (!moved.current) return;
    const id = focusAnswer.current;
    focusAnswer.current = null;
    const target = id && (document.getElementById(`answer-${id}`) ?? document.getElementById(`write-${id}`));
    (target || heading.current)?.focus();
  }, [step, finished]);

  function move(next: number) {
    moved.current = true;
    setStep(next);
    setMessage('');
  }

  async function persist(submit: boolean) {
    if (pending.current) return;
    setMessage('');
    if (!canSaveAttribution) {
      setAttributionDraftWarning(true);
      return;
    }
    setAttributionDraftWarning(false);
    pending.current = true;
    setBusy(true);
    try {
      const result = await fetch(`/api/backend/report-reflections/mine/${data.report.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ answers, revision, submit }),
      });
      if (!result.ok) {
        setMessage(result.status === 409 ? 'Draf berubah atau sudah dikirim. Periksa kiriman pada perangkat lain.'
          : 'Simpan belum berhasil. Isian masih ada. Coba lagi saat tersambung.');
        return;
      }
      const saved = await result.json() as { revision: number; submittedAt: string | null;
        feedbackPreviouslySent?: boolean; testimonialStatus?: string | null };
      setRevision(saved.revision);
      if (submit && saved.submittedAt) {
        moved.current = true;
        setTestimonialStatus(saved.testimonialStatus ?? null);
        setFinished(true);
        if (saved.feedbackPreviouslySent) setMessage('Refleksi tersimpan. Masukan umum semester ini sudah diterima sebelumnya.');
      } else setMessage('Draf tersimpan. Anda dapat melanjutkan nanti.');
    } catch {
      setMessage('Simpan belum berhasil. Isian masih ada. Coba lagi saat tersambung.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function withdrawTestimonial() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch(`/api/backend/homepage-testimonials/mine/${data.report.id}`, {
        method: 'PUT', cache: 'no-store',
      });
      if (!response.ok) throw new Error('Pencabutan gagal');
      setTestimonialStatus('withdrawn');
      heading.current?.focus();
    } catch {
      setMessage('Izin tayang belum dapat dicabut. Coba lagi.');
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  if (finished) return <main className={`${reflectionGutter} max-w-2xl`}>
    <section className="space-y-4 rounded-2xl border bg-card p-4 sm:p-6">
      <h1 ref={heading} tabIndex={-1} className="text-2xl font-semibold">
        {draft?.exemptedAt && !draft.submittedAt ? 'Akses rapor tersedia' : 'Refleksi selesai'}
      </h1>
      <p className="text-muted-foreground">Rapor {student ? data.report.studentNameSnapshot : childName} tersedia untuk semester ini.</p>
      {!draft?.exemptedAt && <p>Terima kasih sudah berbagi.</p>}
      {message && <p role="status">{message}</p>}
      <Button asChild className="min-h-11"><Link href={reportLink}>Buka Rapor</Link></Button>
      {!student && testimonialStatus && <div className="space-y-2 border-t pt-3">
        <p className="text-sm [overflow-wrap:anywhere]">{testimonialStatus === 'withdrawn' ? 'Izin tayang testimoni telah dicabut.'
          : testimonialStatus === 'published' ? answers.homepageConsent === 'named'
            ? `Testimoni Anda tampil sebagai Ortu/Wali ${nickname} · ${answers.homepageClass}.`
            : 'Testimoni Anda tampil tanpa nama di beranda.'
          : testimonialStatus === 'pending' ? 'Testimoni Anda sedang ditinjau.'
          : 'Ulasan Anda tersimpan sebagai masukan untuk sekolah.'}</p>
        {testimonialStatus !== 'withdrawn' && <Button variant="outline" className="min-h-11" disabled={busy}
          onClick={() => void withdrawTestimonial()}>Cabut izin tayang</Button>}
      </div>}
      {!draft?.exemptedAt && <div className="space-y-1 border-t pt-3">
        <a href={SCHOOL_GOOGLE_REVIEW_URL} target="_blank" rel="noopener noreferrer"
          className="inline-flex min-h-11 items-center gap-2 rounded-sm text-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring">
          Beri ulasan di Google Maps <ArrowUpRight className="size-4" aria-hidden />
        </a>
        <p className="text-sm text-muted-foreground">Google mungkin meminta Anda masuk untuk menulis ulasan.</p>
      </div>}
      {student && !draft?.exemptedAt && <details>
        <summary className="min-h-11 cursor-pointer py-3 font-medium">Lihat jawaban saya</summary>
        <dl className="space-y-3">{data.sections.flatMap(group => group.questions.map(q => (
          <div key={q.id}><dt className="font-medium">{q.id}. {q.text}</dt><dd>{q.choices.find(choice => choice.value === answers[q.id])?.label ?? '—'}</dd></div>
        )))}{data.writing.map(q => <div key={q.id}><dt className="font-medium">{q.id}. {q.text}</dt><dd className="whitespace-pre-wrap break-words">{answers[q.id]}</dd></div>)}
        {answers.rating && <div><dt className="font-medium">Rating pengalaman di sekolah</dt><dd>{answers.rating} dari 5 bintang</dd></div>}
        {answers.feedback && <div><dt className="font-medium">Kesan tentang sekolah</dt><dd className="whitespace-pre-wrap break-words">{answers.feedback}</dd></div>}
        </dl>
      </details>}
    </section>
  </main>;

  return <main className={`${reflectionGutter} max-w-3xl space-y-5`}>
    <header className="space-y-2">
      <p className="text-sm font-medium text-muted-foreground">Rapor · {data.report.academicYear} · Semester {data.report.semester}</p>
      <h1 className="text-2xl font-semibold md:text-3xl">{student ? 'Refleksi diri' : 'Refleksi orang tua dan wali'}</h1>
      <p className="text-muted-foreground">{student ? data.report.studentNameSnapshot : childName}</p>
      {!student && <div className="space-y-1 text-sm">
        <p className="font-semibold">Mari sejenak melihat perjalanan anak kita.</p>
        <p>Terima kasih sudah mendampingi anak Anda selama satu semester. Setiap anak bertumbuh dengan cara dan waktunya sendiri. Pilih jawaban yang terasa paling dekat dengan pengalaman Anda. Anda boleh melewati pertanyaan yang belum ingin dijawab.</p>
        <p>Jawaban membantu sekolah memahami dukungan yang dibutuhkan dan tidak memengaruhi nilai anak.</p>
      </div>}
      <p className="text-sm">{student
        ? 'Jawaban yang dikirim dapat kamu baca kembali. BK yang ditugaskan dan Kepala Sekolah berwenang dapat membacanya untuk pendampingan.'
        : 'Jawaban Anda membantu sekolah mendampingi anak. Kiriman dapat dibaca oleh Wali Kelas, BK, Kepala Sekolah, dan Waka Humas sesuai kewenangan.'}</p>
      {!student && data.otherChildren && <Link className="inline-flex min-h-11 items-center underline underline-offset-4" href={`/dashboard/rapor?${period}`}>Ganti anak</Link>}
      <label htmlFor="reflection-progress" className="block text-sm font-medium">
        {required.length - missing.length}/{required.length} pertanyaan terisi
      </label>
      <progress id="reflection-progress" className="h-2 w-full accent-primary" max={required.length} value={required.length - missing.length} />
    </header>
    <section className="space-y-5 rounded-2xl border bg-card p-4 md:p-6" aria-busy={busy}>
      <h2 className="text-xl font-semibold" ref={heading} tabIndex={-1}>
        {summary ? 'Tinjau kiriman' : section?.label ?? (student ? 'Langkah berikutnya' : 'Kesan dan pesan')}
      </h2>
      {section?.questions.map(q => <fieldset key={q.id} disabled={!hydrated || busy} className="space-y-2 border-b pb-4">
        <legend className="pb-2 font-medium">{student ? `${q.id}. ` : ''}{q.text}</legend>
        <div className="grid gap-2 sm:grid-cols-2">{q.choices.map(choice => (
          <label key={choice.value} className="flex min-h-11 items-start gap-3 rounded-lg border p-3 has-[:checked]:border-primary">
            <input type="radio" id={q.choices[0]?.value === choice.value ? `answer-${q.id}` : undefined}
              className="mt-0.5 h-4 w-4 shrink-0 accent-primary" name={q.id} value={choice.value}
              checked={answers[q.id] === choice.value}
              onChange={() => setAnswers(current => ({ ...current, [q.id]: choice.value }))} />
            <span>{choice.label}</span>
          </label>
        ))}</div>
      </fieldset>)}
      {!section && !summary && student && <p className="text-sm text-muted-foreground">Jawab dengan kata-katamu sendiri. Jawaban singkat juga boleh.</p>}
      {!section && !summary && data.writing.filter(q => q.id !== 'feedback').map(q => <div key={q.id} className="space-y-2">
        <label htmlFor={`write-${q.id}`} className="font-medium">{student ? `${q.id}. ` : ''}{q.text}</label>
        {q.help && <p id={`help-${q.id}`} className="text-sm text-muted-foreground">{q.help}</p>}
        <Textarea id={`write-${q.id}`} aria-describedby={q.help ? `help-${q.id}` : undefined} disabled={!hydrated || busy}
          placeholder={q.example}
          required={student} maxLength={500} rows={3} value={answers[q.id] ?? ''}
          onChange={event => setAnswers(current => ({ ...current, [q.id]: event.target.value }))} />
        {!student && q.id === 'message' && <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={answers.shareMessage === 'yes'}
            disabled={!hydrated || busy || !answers.message?.trim()} onChange={e => setAnswers(current => {
              const { shareMessage: _old, ...rest } = current;
              return e.target.checked ? { ...rest, shareMessage: 'yes' } : rest;
            })} />Bagikan pesan ini kepada anak
        </label>}
      </div>)}
      {!section && !summary && !student && <div className="space-y-2">
        <label className="flex min-h-11 items-center gap-2 text-sm">
          <input type="checkbox" checked={answers.contact === 'yes'} disabled={!hydrated || busy}
            onChange={e => setAnswers(current => {
              const { contact: _old, ...rest } = current;
              return e.target.checked ? { ...rest, contact: 'yes' } : rest;
            })} />Saya ingin dihubungi Wali Kelas atau BK
        </label>
        <p className="text-sm text-muted-foreground">Wali Kelas atau BK dapat melihat permintaan ini. Hindari menuliskan nomor telepon, NIK, atau informasi pribadi yang tidak perlu.</p>
      </div>}
      {summary && (missing.length > 0 ? <div className="space-y-2" role="status">
        <p>{missing.length} jawaban masih perlu diisi.</p>
        <div className="flex flex-wrap gap-2">{missing.map(question => (
          <Button key={question.id} variant="outline" className="min-h-11" onClick={() => {
            focusAnswer.current = question.id;
            move(question.page);
          }}>{student ? `Butir ${question.id}` : data.sections[question.page]?.questions.find(item => item.id === question.id)?.text}</Button>
        ))}</div>
      </div> : <p>{student ? 'Ke-53 jawaban siap dikirim.' : 'Refleksi siap dikirim.'}</p>)}
      {summary && <fieldset disabled={!hydrated || busy} aria-describedby="rating-help" className="space-y-3">
        <legend className="font-semibold">Pengalaman di sekolah</legend>
        <p id="rating-help" className="text-sm text-muted-foreground">Boleh beri bintang atau lanjut tanpa memilih.</p>
        <div className="flex flex-wrap gap-1.5">
          {starRatings.map(value => <label key={value} className="relative">
            <input ref={value === '1' ? firstStar : undefined} type="radio" name="school-rating" value={value} checked={answers.rating === value}
              aria-label={`${value} dari 5 bintang`} className="peer sr-only"
              onChange={() => setAnswers(current => {
                return { ...(value === '4' || value === '5' ? current : cleanTestimonialConsent(current)), rating: value };
              })} />
            <span className="flex size-11 cursor-pointer items-center justify-center rounded-lg border border-input bg-background text-foreground hover:border-foreground peer-checked:border-primary peer-checked:bg-primary/10 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring peer-disabled:cursor-default">
              <Star aria-hidden className={`size-5 ${Number(answers.rating) >= Number(value) ? 'fill-current text-amber-700 dark:text-amber-300' : ''}`} />
            </span>
          </label>)}
        </div>
        {answers.rating && <div className="flex flex-wrap items-center gap-x-3 text-sm">
          <span>{answers.rating} dari 5 bintang</span>
          <Button type="button" variant="ghost" className="min-h-11" onClick={() => {
            setAnswers(current => {
              const { rating: _rating, ...rest } = cleanTestimonialConsent(current);
              return rest;
            });
            firstStar.current?.focus();
          }}>Hapus pilihan</Button>
        </div>}
        {(student || showParentFeedback) && <div className="space-y-2">
          <label htmlFor="school-impression" className="font-medium">Kesan untuk sekolah</label>
          <p id="school-impression-help" className="text-sm text-muted-foreground">Apa yang berkesan atau bisa kami perbaiki?</p>
          <Textarea id="school-impression" aria-describedby="school-impression-help"
            rows={3} maxLength={500} value={answers.feedback ?? ''}
            onChange={event => setAnswers(current => {
              return { ...cleanTestimonialConsent(current), feedback: event.target.value };
            })} />
          {showParentFeedback && <label className="grid gap-2 text-sm">Topik
            <select className="min-h-11 rounded-md border bg-background px-3" value={answers.topic ?? ''}
              onChange={e => setAnswers(current => {
                const { topic: _old, ...rest } = current;
                return e.target.value ? { ...rest, topic: e.target.value } : rest;
              })}>
              <option value="">Pilih topik</option>{data.topics?.map(topic => <option key={topic}>{topic}</option>)}
            </select>
          </label>}
        </div>}
        {offerTestimonial && <div className="space-y-3 rounded-lg border p-3 text-sm">
          <label className="flex min-h-11 items-start gap-3">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={testimonialConsent}
              onChange={event => setAnswers(current => {
                const rest = cleanTestimonialConsent(current);
                return event.target.checked ? { ...rest, homepageConsent: 'yes' } : rest;
              })} />
            <span>
              <span className="block font-medium">Izinkan kesan dan bintang saya tampil di beranda</span>
              <span className="block text-muted-foreground">Sekolah meninjau testimoni sebelum tayang. Hindari data pribadi dalam kutipan. Izin dapat dicabut di Rapor → Izin testimoni.</span>
            </span>
          </label>
          {testimonialConsent && reportClass && <div className="space-y-2 border-t pt-2">
            <label className="flex min-h-11 items-center gap-3 font-medium">
              <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={namedTestimonial}
                onChange={event => setAnswers(current => {
                  const rest = cleanTestimonialConsent(current);
                  return event.target.checked
                    ? { ...rest, homepageConsent: 'named', homepageClass: reportClass }
                    : { ...rest, homepageConsent: 'yes' };
                })} /> Tampilkan panggilan dan kelas siswa
            </label>
            {namedTestimonial ? <>
              <label htmlFor="testimonial-nickname" className="font-medium">Panggilan siswa</label>
              <Input id="testimonial-nickname" className="min-h-11" autoComplete="off" maxLength={24}
                aria-describedby="testimonial-attribution-preview"
                value={answers.homepageNickname ?? ''}
                onChange={event => setAnswers(current => ({ ...current, homepageNickname: event.target.value }))} />
              <p id="testimonial-attribution-preview" className="text-muted-foreground [overflow-wrap:anywhere]">
                Tampil di beranda sebagai Ortu/Wali {nickname || '[panggilan]'} · {answers.homepageClass}.
              </p>
              {!canSubmitAttribution && <p className="text-muted-foreground">
                {answers.homepageClass !== reportClass ? 'Pilih kembali izin untuk memakai kelas pada rapor terbaru.'
                  : 'Isi satu panggilan dengan huruf. Tanda hubung dan apostrof boleh digunakan.'}
              </p>}
            </> : <p className="text-muted-foreground">Testimoni akan tampil tanpa nama dan kelas.</p>}
          </div>}
        </div>}
      </fieldset>}
      {attributionDraftWarning && !canSaveAttribution &&
        <p className="text-sm" role="status">Periksa panggilan dan kelas di bagian Tinjau kiriman sebelum menyimpan.</p>}
      {message && <p className="text-sm" role="status">{message}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {step > 0 && <Button variant="outline" className="min-h-11" disabled={!hydrated || busy} onClick={() => move(step - 1)}>Kembali</Button>}
        <Button variant="outline" className="min-h-11" disabled={!hydrated || busy} onClick={() => void persist(false)}>Simpan draf</Button>
        {summary ? <Button className="min-h-11" disabled={!hydrated || busy || missing.length > 0 || !canSubmitAttribution}
          onClick={() => void persist(true)}>{student ? 'Kirim refleksi' : 'Selesaikan refleksi'}</Button>
          : <Button className="min-h-11" disabled={!hydrated || busy} onClick={() => move(step + 1)}>Lanjut</Button>}
      </div>
    </section>
    <details className="rounded-lg border bg-card px-4">
      <summary className="min-h-11 cursor-pointer py-3 font-medium">Butuh bantuan membuka rapor?</summary>
      <p className="pb-4 text-sm text-muted-foreground">Hubungi Wali Kelas atau Tata Usaha untuk bantuan akses, perangkat, atau informasi pengambilan rapor.</p>
    </details>
  </main>;
}
