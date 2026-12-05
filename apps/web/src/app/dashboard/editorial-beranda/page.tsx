import { getServerSession } from 'next-auth';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { authOptions } from '@/lib/auth';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import EditorialTestimonials from './testimonials';

export default async function EditorialHomepage() {
  const session = await getServerSession(authOptions);
  if (!session) redirect('/login');
  const authority = await resolveDashboardAuthority(session);
  if (!authority.hasRole('WAKA_HUMAS') || !authority.can('school.testimonial.moderate')) redirect('/dashboard');

  return <main className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6">
    <header className="space-y-2">
      <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Editorial Beranda</h1>
      <p className="text-muted-foreground">Kelola konten yang ditampilkan pada halaman publik sekolah.</p>
    </header>
    <nav aria-label="Konten beranda" className="border-b">
      <Link href="/dashboard/editorial-beranda" aria-current="page"
        className="inline-flex min-h-11 items-center border-b-2 border-primary px-2 text-sm font-semibold">
        Testimoni
      </Link>
    </nav>
    <EditorialTestimonials />
  </main>;
}
