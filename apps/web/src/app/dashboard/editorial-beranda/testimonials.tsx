'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { StarRating } from '@/components/ui/star-rating';

const filters = [
  { value: 'pending', label: 'Perlu tinjauan' },
  { value: 'published', label: 'Tayang' },
  { value: 'declined', label: 'Tidak tayang' },
  { value: 'withdrawn', label: 'Izin dicabut' },
] as const;
type Status = typeof filters[number]['value'];
type Action = 'publish' | 'decline' | 'hide';
type Review = { reflectionId: string; quote: string; rating: number;
  attribution: { nickname: string; className: string } | null };
type Queue = { items: Review[]; hasMore: boolean };
const endpoint = '/api/backend/homepage-testimonials/editorial';

export default function EditorialTestimonials() {
  const [status, setStatus] = useState<Status>('pending');
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [queue, setQueue] = useState<Queue | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState(false);
  const [denied, setDenied] = useState(false);

  useEffect(() => {
    if (denied) return;
    const request = new AbortController();
    void (async () => {
      try {
        const response = await fetch(`${endpoint}?${new URLSearchParams({ status, page: String(page) })}`,
          { cache: 'no-store', signal: request.signal });
        if (request.signal.aborted) return;
        if (response.status === 401 || response.status === 403) {
          setDenied(true);
          return;
        }
        if (!response.ok) throw new Error();
        const data: Queue = await response.json();
        if (!request.signal.aborted) setQueue(data);
      } catch {
        if (!request.signal.aborted) setError('Daftar testimoni belum dapat dimuat.');
      }
    })();
    return () => request.abort();
  }, [status, page, revision, denied]);

  function navigate(nextStatus: Status, nextPage: number) {
    setQueue(null);
    setError('');
    setStatus(nextStatus);
    setPage(nextPage);
    setRevision(value => value + 1);
  }

  async function review(item: Review, action: Action) {
    setPending(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(`${endpoint}/${item.reflectionId}`, {
        method: 'PUT', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(action === 'publish' ? { action, positiveAndAnonymous: true } : { action }),
      });
      if (response.status === 401 || response.status === 403) {
        setQueue(null);
        setDenied(true);
        return;
      }
      if (response.status === 409) {
        navigate(status, page);
        setNotice('Status testimoni berubah. Daftar dimuat ulang.');
        return;
      }
      if (!response.ok) throw new Error();
      setNotice(action === 'publish' ? 'Testimoni telah ditayangkan di beranda.' : 'Testimoni tidak ditampilkan di beranda.');
      navigate(status, page);
    } catch {
      setError('Keputusan belum dapat dikonfirmasi. Muat ulang daftar sebelum mencoba lagi.');
      setQueue(null);
    } finally {
      setPending(false);
    }
  }

  return <section className="space-y-4" aria-labelledby="editorial-testimonials">
    <div className="space-y-1">
      <h2 id="editorial-testimonials" className="text-xl font-semibold">Testimoni keluarga</h2>
      <p className="text-sm text-muted-foreground">Tinjau ulasan 4–5 bintang dari keluarga yang memberi izin tayang.</p>
    </div>
    {denied ? <p role="alert">Izin Editorial Beranda tidak berlaku. Muat ulang halaman jika akses Anda dipulihkan.</p> : <>
      <div role="group" aria-label="Status testimoni" className="flex flex-wrap gap-2">
        {filters.map(filter => <Button key={filter.value} type="button" size="sm" className="min-h-11"
          variant={status === filter.value ? 'default' : 'outline'} aria-pressed={status === filter.value}
          disabled={pending} onClick={() => navigate(filter.value, 1)}>{filter.label}</Button>)}
      </div>
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {error ? <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className="text-sm">{error}</p>
        <Button type="button" variant="outline" className="min-h-11" onClick={() => navigate(status, page)}>Muat ulang daftar</Button>
      </div> : !queue ? <p role="status" className="text-sm text-muted-foreground">Memuat testimoni…</p>
        : queue.items.length ? <ul className="divide-y rounded-xl border bg-card">
          {queue.items.map(item => <ReviewRow key={item.reflectionId} item={item} status={status}
            pending={pending} onReview={action => void review(item, action)} />)}
        </ul> : <p className="text-sm text-muted-foreground">Belum ada testimoni pada daftar ini.</p>}
      {(page > 1 || queue?.hasMore) && <nav aria-label="Halaman testimoni" className="flex flex-wrap items-center gap-2">
        <Button variant="outline" className="min-h-11" disabled={page === 1 || pending} onClick={() => navigate(status, page - 1)}>Sebelumnya</Button>
        <span className="text-sm">Halaman {page}</span>
        <Button variant="outline" className="min-h-11" disabled={!queue?.hasMore || pending} onClick={() => navigate(status, page + 1)}>Berikutnya</Button>
      </nav>}
    </>}
  </section>;
}

function ReviewRow({ item, status, pending, onReview }: {
  item: Review; status: Status; pending: boolean; onReview: (action: Action) => void;
}) {
  const [verified, setVerified] = useState(false);
  return <li className="space-y-3 p-4 sm:p-5">
    <StarRating rating={item.rating} />
    <blockquote className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.quote}</blockquote>
    {item.attribution && <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
      Tampil sebagai Ortu/Wali {item.attribution.nickname} · {item.attribution.className}
    </p>}
    {status === 'pending' && <>
      <label className="flex min-h-11 items-center gap-2 text-sm">
        <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={verified} disabled={pending}
          onChange={event => setVerified(event.target.checked)} /> Kutipan ini positif dan bebas dari data pribadi.
      </label>
      <div className="flex flex-wrap gap-2">
        <Button className="min-h-11" disabled={pending || !verified} onClick={() => onReview('publish')}>Tayangkan</Button>
        <Button variant="outline" className="min-h-11" disabled={pending} onClick={() => onReview('decline')}>Jangan tayangkan</Button>
      </div>
    </>}
    {status === 'published' && <Button variant="outline" className="min-h-11"
      disabled={pending} onClick={() => onReview('hide')}>Tarik dari beranda</Button>}
  </li>;
}
