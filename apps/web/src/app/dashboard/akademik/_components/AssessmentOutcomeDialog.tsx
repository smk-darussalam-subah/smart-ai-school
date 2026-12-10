'use client';

import { useRef, type ComponentProps, type Ref } from 'react';
import { CircleCheck } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

type OutcomeAction = { label: string; onClick: () => void };
export type AssessmentOutcome = { title: string; description: string; detail?: string };
const focus = 'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--staff-focus,#0965ab)]';

export function AssessmentOutcomeContent({ result, context, primary, secondary, onClose, titleRef }: {
  result: AssessmentOutcome;
  context?: string;
  primary?: OutcomeAction;
  secondary?: OutcomeAction;
  onClose: () => void;
  titleRef?: Ref<HTMLHeadingElement>;
}) {
  return <div className="space-y-4">
    <header className="space-y-2 pr-10">
      <span className="inline-flex rounded-full bg-emerald-50 p-2 text-emerald-800"><CircleCheck className="h-5 w-5" aria-hidden /></span>
      <DialogTitle ref={titleRef} tabIndex={-1} className="leading-snug focus:outline-none">{result.title}</DialogTitle>
      {context && <p className="break-words text-sm font-semibold">{context}</p>}
      <DialogDescription className="text-sm text-[var(--staff-muted,#475569)]">{result.description}</DialogDescription>
    </header>
    {result.detail && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-800">{result.detail}</p>}
    <footer className="flex flex-wrap gap-2 border-t border-[var(--staff-line,#cbd5e1)] pt-3">
      {primary && <button type="button" onClick={primary.onClick}
        className={`min-h-11 rounded-lg bg-emerald-700 px-4 text-sm font-semibold text-white hover:bg-emerald-800 ${focus}`}>{primary.label}</button>}
      {secondary && <button type="button" onClick={secondary.onClick}
        className={`min-h-11 rounded-lg border border-[var(--staff-line,#cbd5e1)] px-3 text-sm font-semibold text-emerald-800 ${focus}`}>{secondary.label}</button>}
      <button type="button" onClick={onClose}
        className={`min-h-11 rounded-lg border border-[var(--staff-line,#cbd5e1)] px-3 text-sm font-semibold ${focus}`}>Tutup hasil</button>
    </footer>
  </div>;
}

export default function AssessmentOutcomeDialog(props: Omit<ComponentProps<typeof AssessmentOutcomeContent>, 'titleRef'>) {
  const title = useRef<HTMLHeadingElement>(null);
  return <Dialog open onOpenChange={open => { if (!open) props.onClose(); }}>
    <DialogContent
      className="z-[90] block max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-md overflow-y-auto bg-[var(--staff-panel,#fff)] p-4 text-[var(--staff-text,#0f172a)] sm:p-5"
      onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }}
      onCloseAutoFocus={event => event.preventDefault()}
    >
      <AssessmentOutcomeContent {...props} titleRef={title} />
    </DialogContent>
  </Dialog>;
}
