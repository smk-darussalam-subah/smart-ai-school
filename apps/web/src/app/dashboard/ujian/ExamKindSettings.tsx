'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { examSurface } from './ExamScheduleList';
import { AssessmentRequestError, assessmentRequest, programButton, programField, programPrimary } from './assessment-program-client';

type Kind = { id: string; name: string; version: number; active: boolean; builtIn: boolean; inUse: boolean; allowsGrade: boolean };
type Detail = Kind & { revision: string };
type Page = { rows: Kind[]; nextCursor: string | null };
type Action = 'rename' | 'visibility' | 'delete';
const base = 'assessment-programs/kinds';

export function ExamKindSettings({ onClose, onChange }: { onClose: () => void; onChange: () => void }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<Page>();
  const [after, setAfter] = useState<string>();
  const [reload, setReload] = useState(0);
  const [target, setTarget] = useState<{ action: Action; name: string; id: string }>();
  const [detail, setDetail] = useState<Detail>();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [allowsGrade, setAllowsGrade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const pending = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  const formHeading = useRef<HTMLHeadingElement | null>(null);
  const listHeading = useRef<HTMLHeadingElement | null>(null);
  const detailId = target?.id;

  function handleFailure(cause: unknown) {
    if (cause instanceof AssessmentRequestError && [401, 403].includes(cause.status)) {
      setDenied(true); setPage(undefined); setTarget(undefined); setDetail(undefined);
      setAdding(false); setName(''); setAllowsGrade(false); setNotice('');
    }
    setError(cause instanceof Error ? cause.message : 'Perubahan belum berhasil.');
  }

  useEffect(() => {
    if (denied) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ q: query.trim() });
    if (after) params.set('after', after);
    const timer = setTimeout(() => void assessmentRequest<Page>(base + '?' + params, 'GET', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) setPage(value); })
      .catch(cause => { if (!controller.signal.aborted) handleFailure(cause); }), 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [after, query, denied, reload]);

  useEffect(() => {
    if (!detailId || denied) return;
    const controller = new AbortController();
    void assessmentRequest<Detail>(base + '/' + detailId, 'GET', undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setDetail(value); setName(value.name); } })
      .catch(cause => { if (!controller.signal.aborted) handleFailure(cause); });
    return () => controller.abort();
  }, [detailId, denied, reload]);

  function resetEditor(focus = true) {
    setAdding(false); setTarget(undefined); setDetail(undefined); setName(''); setAllowsGrade(false);
    if (focus) requestAnimationFrame(() => { (trigger.current?.isConnected ? trigger.current : listHeading.current)?.focus(); });
  }

  function refresh(cursor?: string) {
    setError(''); setPage(undefined); setAfter(cursor); setReload(previous => previous + 1);
  }

  function edit(item: Kind, action: Action, opener: HTMLElement) {
    trigger.current = opener; setAdding(false); setNotice(''); setError(''); setDetail(undefined);
    setTarget({ action, name: item.name, id: item.id });
    requestAnimationFrame(() => formHeading.current?.focus());
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current || denied || (!adding && (!target || detail?.id !== target.id))) return;
    pending.current = true; setBusy(true); setError(''); setNotice('');
    try {
      if (adding) await assessmentRequest(base + '/managed', 'POST', { name, allowsGrade });
      else if (detail && target) {
        const path = base + '/' + detail.id;
        if (target.action === 'delete') await assessmentRequest(path, 'DELETE', { revision: detail.revision });
        else await assessmentRequest(path, 'PUT', { revision: detail.revision,
          change: target.action === 'rename' ? { action: 'rename', name } : { action: 'visibility', active: !detail.active } });
      }
      resetEditor(false); setQuery(''); refresh(); onChange();
      setNotice(adding ? 'Jenis asesmen ditambahkan.' : target?.action === 'delete' ? 'Jenis belum terpakai telah dihapus.' :
        target?.action === 'visibility' && detail?.active ? 'Jenis dinonaktifkan untuk pilihan baru.' : 'Perubahan disimpan.');
      requestAnimationFrame(() => listHeading.current?.focus());
    } catch (cause) {
      handleFailure(cause);
      if (cause instanceof AssessmentRequestError && [404, 409].includes(cause.status)) {
        setDetail(undefined); resetEditor();
        setPage(undefined); setAfter(undefined); setReload(previous => previous + 1);
      }
    } finally { pending.current = false; setBusy(false); }
  }

  const action = target?.action;
  const validTarget = detail?.id === target?.id && detail && !detail.builtIn && (!detail.inUse || action === 'visibility');
  const heading = adding ? 'Tambah jenis asesmen' : action === 'rename' ? 'Edit nama jenis' : action === 'delete' ? 'Hapus jenis asesmen?' :
    detail?.active ? 'Nonaktifkan jenis asesmen?' : 'Aktifkan jenis asesmen?';
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose(); }}>
    <DialogContent closeDisabled={busy} className={'max-h-[85dvh] w-[calc(100%_-_1.5rem)] overflow-y-auto ' + examSurface}>
      <DialogTitle>Pengaturan ujian</DialogTitle>
      <DialogDescription>Jenis yang aktif muncul pada pilihan asesmen baru.</DialogDescription>
      {error && <p role="alert" className="rounded-lg bg-rose-50 p-3 text-sm text-rose-900 dark:bg-rose-950 dark:text-rose-100">{error}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {denied ? <button type="button" className={programButton} onClick={() => { setDenied(false); setQuery(''); refresh(); }}>Periksa akses</button> :
        adding || target ? <form className="space-y-3" onSubmit={save}>
          <h3 ref={formHeading} tabIndex={-1} className="font-semibold">{heading}</h3>
          {target && <p className="break-words text-sm">{target.name}</p>}
          {(adding || (validTarget && action === 'rename')) && <label className="grid gap-1 text-sm">Nama jenis
            <input className={programField} value={name} onChange={event => setName(event.target.value)}
              required minLength={3} maxLength={80} disabled={busy} /></label>}
          {adding && <label className="flex min-h-11 items-center gap-2 text-sm">
            <input type="checkbox" checked={allowsGrade} onChange={event => setAllowsGrade(event.target.checked)} disabled={busy} />
            Izinkan jenis ini masuk penilaian akhir</label>}
          {target && !detail && !error && <p role="status">Memeriksa jenis dan riwayatnya…</p>}
          {detail && !validTarget && <p role="status">Jenis bawaan dan riwayat jenis terpakai dilindungi.</p>}
          {validTarget && action === 'visibility' && <p className="text-sm">Perubahan berlaku pada pilihan baru. Riwayat dan jadwal lama tetap tersedia.</p>}
          {validTarget && action === 'delete' && <p className="text-sm">Jenis ini belum dipakai. Konfirmasi untuk menghapusnya.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={programButton} disabled={busy} onClick={() => { setError(''); resetEditor(); }}>Batal</button>
            <button className={programPrimary} disabled={busy || (!adding && !validTarget)}>{busy ? 'Menyimpan…' :
              action === 'delete' ? 'Hapus jenis' : action === 'visibility' ?
                detail?.active ? 'Nonaktifkan jenis' : 'Aktifkan jenis' : 'Simpan jenis'}</button>
          </div>
        </form> : <section className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 ref={listHeading} tabIndex={-1} className="font-semibold">Jenis asesmen</h3>
            <button type="button" className={programPrimary} onClick={event => {
              trigger.current = event.currentTarget; setError(''); setNotice(''); setAdding(true);
              requestAnimationFrame(() => formHeading.current?.focus());
            }}>Tambah jenis</button>
          </div>
          <label className="grid gap-1 text-sm">Cari jenis
            <input className={programField} type="search" value={query} maxLength={80} onChange={event => { setQuery(event.target.value); refresh(); }} /></label>
          {!page && !error && <p role="status">Memuat jenis asesmen…</p>}
          {page?.rows.length === 0 && <p role="status">Jenis asesmen tidak ditemukan.</p>}
          <ul className="divide-y divide-[var(--staff-line,#cbd5e1)]">
            {page?.rows.map(item => <li key={item.id} className="min-w-0 space-y-2 py-3">
              <p className="break-words font-semibold">{item.name}</p>
              <p className="text-sm text-[var(--staff-muted,#475569)]">{item.active ? 'Aktif' : 'Nonaktif'} · {item.builtIn ? 'Bawaan' : item.inUse ? 'Dipakai' : 'Belum dipakai'} · v{item.version}</p>
              {!item.builtIn && <div className="flex flex-wrap gap-2">
                {!item.inUse && <button type="button" className={programButton} aria-label={'Edit ' + item.name}
                  onClick={event => edit(item, 'rename', event.currentTarget)}>Edit</button>}
                <button type="button" className={programButton} aria-label={(item.active ? 'Nonaktifkan ' : 'Aktifkan ') + item.name}
                  onClick={event => edit(item, 'visibility', event.currentTarget)}>{item.active ? 'Nonaktifkan' : 'Aktifkan'}</button>
                {!item.inUse && <button type="button" className={programButton + ' text-rose-800 dark:text-rose-200'} aria-label={'Hapus ' + item.name}
                  onClick={event => edit(item, 'delete', event.currentTarget)}>Hapus</button>}
              </div>}
            </li>)}
          </ul>
          <div className="flex flex-wrap gap-2">
            {after && <button type="button" className={programButton} onClick={() => refresh()}>Halaman pertama</button>}
            {page?.nextCursor && <button type="button" className={programButton} onClick={() => refresh(page.nextCursor ?? undefined)}>Halaman berikutnya</button>}
            {error && <button type="button" className={programButton} onClick={() => refresh()}>Muat ulang jenis</button>}
          </div>
        </section>}
    </DialogContent>
  </Dialog>;
}

