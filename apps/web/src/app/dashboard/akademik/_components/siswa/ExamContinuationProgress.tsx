type Props = { savedCount: number; remainingCount: number; room: string };

export default function ExamContinuationProgress({ savedCount, remainingCount, room }: Props) {
  return <section aria-labelledby="continuation-progress" className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
    <h3 id="continuation-progress" className="font-bold">Lanjutkan ujian</h3>
    <p className="break-words text-sm text-[var(--muted)]">{room}</p>
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <strong>{savedCount} jawaban tersimpan</strong>
      <span className="rounded-md bg-indigo-100 px-2 py-1 font-semibold text-indigo-950 dark:bg-indigo-950 dark:text-indigo-100">
        {remainingCount} soal tersisa
      </span>
    </div>
    <progress aria-label="Jawaban dari ujian asal" className="block h-2 w-full accent-emerald-700"
      value={savedCount} max={savedCount + remainingCount} />
    <p className="text-sm text-[var(--muted)]">Jawaban dari ujian asal terkunci dan tetap dihitung. Kerjakan soal yang masih tersisa.</p>
  </section>;
}
