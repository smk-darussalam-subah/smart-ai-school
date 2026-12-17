import Link from 'next/link';
import { followUpAccent, followUpHref, type TeachingFollowUp } from '@/lib/teaching-follow-up';

export default function TeachingFollowUpList({ items, partial, preview = false, emptyText = 'Tidak ada tindakan pembelajaran harian.' }: {
  items: TeachingFollowUp[];
  partial: boolean;
  preview?: boolean;
  emptyText?: string;
}) {
  return (
    <section className="overflow-hidden rounded-xl border bg-card" aria-label="Tindakan pembelajaran">
      <header className={`flex flex-wrap items-center justify-between gap-2 px-4 py-3 ${followUpAccent}`}>
        <div>
          <h2 className="font-semibold">
            Perlu ditindaklanjuti
            {items.length > 0 && <span className="ml-2 inline-flex min-w-6 justify-center rounded-full bg-orange-800 px-1.5 text-xs leading-6 text-white" aria-label={`${items.length} tindakan ditampilkan`}>
              {items.length}
            </span>}
          </h2>
          <p className="text-sm">Sesi dan presensi sesuai penugasan Anda.</p>
        </div>
        {preview && <Link href={followUpHref} className="inline-flex min-h-11 items-center rounded-md px-2 font-semibold underline underline-offset-4">
          Lihat semua tindak lanjut
        </Link>}
      </header>
      {partial && <p className="px-4 py-3 text-sm text-muted-foreground" role="status">Sebagian status belum dapat dipastikan atau aksesnya tidak tersedia.</p>}
      {items.length > 0 ? (
        <ul className="divide-y px-4">
          {(preview ? items.slice(0, 3) : items).map(item => (
            <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" key={item.id}>
              <div className="min-w-0">
                <p className="font-semibold">{item.title}</p>
                <p className="text-sm text-muted-foreground">{item.detail}</p>
                <p className="text-sm text-muted-foreground">{item.reminder === 'start'
                  ? 'Periksa jadwal dan mulai sesi dari rincian.'
                  : 'Cocokkan daftar siswa dan lengkapi presensi per JP.'}</p>
              </div>
              <Link href={item.href} className="inline-flex min-h-11 shrink-0 items-center self-start rounded-md border px-3 text-sm font-semibold hover:bg-muted sm:self-auto">{item.action}</Link>
            </li>
          ))}
        </ul>
      ) : !partial && <p className="px-4 py-3 text-sm text-muted-foreground">{emptyText}</p>}
    </section>
  );
}
