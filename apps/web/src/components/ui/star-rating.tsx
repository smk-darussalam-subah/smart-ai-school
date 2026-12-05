import { Star } from 'lucide-react';

export function StarRating({ rating }: { rating: number }) {
  return (
    <span role="img" aria-label={`${rating} dari 5 bintang`} className="inline-flex items-center gap-2">
      <span aria-hidden className="inline-flex gap-0.5">
        {[1, 2, 3, 4, 5].map(value => (
          <Star key={value} className={`size-[18px] ${value <= rating
            ? 'fill-current text-amber-700 dark:text-amber-300'
            : 'text-slate-500 dark:text-slate-400'}`} />
        ))}
      </span>
      <span aria-hidden className="text-sm font-semibold tabular-nums">{rating}/5</span>
    </span>
  );
}
