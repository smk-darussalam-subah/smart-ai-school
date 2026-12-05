'use client';

import { useEffect, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { StarRating } from '@/components/ui/star-rating';
import { SCHOOL_GOOGLE_PROFILE_URL } from '@/lib/school-google-profile';

type Testimonial = { quote: string; rating: number; attribution?: { nickname: string; className: string } };

export function Testimoni() {
  const [reviews, setReviews] = useState<Testimonial[]>([]);

  useEffect(() => {
    const request = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/backend/homepage-testimonials/public', {
          cache: 'no-store', credentials: 'omit', signal: request.signal,
        });
        if (!response.ok) return;
        const result: Testimonial[] = await response.json();
        if (!request.signal.aborted) setReviews(result);
      } catch {
        // The school profile remains available when testimonials cannot be loaded.
      }
    })();
    return () => request.abort();
  }, []);

  return (
    <section id="testimoni" aria-labelledby="testimoni-heading" className="bg-smk-sand py-[70px] md:py-[90px]">
      <div className="mx-auto max-w-[1180px] px-5 text-center md:px-6">
        <h2 id="testimoni-heading" className="font-fraunces text-[clamp(26px,3.4vw,42px)] font-semibold leading-tight tracking-tight text-smk-ink">
          {reviews.length ? 'Cerita orang tua dan wali' : 'Kenali SMK Darussalam Subah'}
        </h2>
        {reviews.length > 0 && <p className="mt-3 text-sm text-smk-ink-soft">Testimoni pilihan, dibagikan dengan izin.</p>}
        {reviews.length > 0 && <ul className={`mx-auto my-6 grid gap-4 text-left ${reviews.length === 1 ? 'max-w-xl' : 'max-w-5xl sm:grid-cols-2'}`}>
          {reviews.map((review, index) => <li key={index} className="space-y-3 rounded-xl border border-smk-ink/10 bg-white p-5">
            <figure className="space-y-3 text-smk-ink">
              <StarRating rating={review.rating} />
              <blockquote className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">&ldquo;{review.quote}&rdquo;</blockquote>
              <figcaption className="text-sm text-smk-ink-soft [overflow-wrap:anywhere]">
                {review.attribution
                  ? `Ortu/Wali ${review.attribution.nickname} · ${review.attribution.className}`
                  : 'Orang tua/wali siswa'}
              </figcaption>
            </figure>
          </li>)}
        </ul>}
        <a href={SCHOOL_GOOGLE_PROFILE_URL} target="_blank" rel="noopener noreferrer"
          className="mt-4 inline-flex min-h-11 items-center gap-2 rounded-sm font-semibold text-smk-emerald-deep underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4">
          Lihat SMK di Google Maps <ArrowUpRight className="size-4" aria-hidden />
        </a>
      </div>
    </section>
  );
}
