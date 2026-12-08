export type FollowUpRequest = {
  sessionId: string; studentId: string; title: string; className: string; name: string; subject?: string | null;
  choice: 'absence' | 'improvement' | 'continuation'; note: string | null; sourceOpensAt: string;
  createdAt: string; evidenceVersion: string; packageId?: string | null; durationMinutes?: number | null;
  package?: { title: string; version: number } | null;
  schedule: { sessionId: string; room: string; opensAt: string; latestEntryAt: string; closesAt: string; publishedAt: string | null } | null;
};

export const followUpLabel = {
  absence: 'Susulan penuh', improvement: 'Perbaikan resmi UTS/UAS', continuation: 'Lanjutan karena gangguan',
} satisfies Record<FollowUpRequest['choice'], string>;

export type FollowUpCursor = { createdAt: string; sessionId: string; studentId: string };
export type FollowUpPage = { rows: FollowUpRequest[]; next: FollowUpCursor | null };
export const followUpTone = {
  absence: 'bg-sky-100 text-sky-950 dark:bg-sky-950 dark:text-sky-100',
  improvement: 'bg-violet-100 text-violet-950 dark:bg-violet-950 dark:text-violet-100',
  continuation: 'bg-indigo-100 text-indigo-950 dark:bg-indigo-950 dark:text-indigo-100',
} satisfies Record<FollowUpRequest['choice'], string>;

export const followUpRowKey = (row: Pick<FollowUpRequest, 'sessionId' | 'studentId'>) => row.sessionId + '/' + row.studentId;
export const followUpGroupKey = ({ sessionId, packageId, choice }: FollowUpRequest) =>
  [sessionId, packageId, choice].join('/');
export const followUpName = (row: FollowUpRequest) => row.subject ?? row.title;
export const followUpMeta = (row: FollowUpRequest) => [row.className,
  row.package && row.package.title + ' · v' + row.package.version].filter(Boolean).join(' · ');
export const followUpStatus = (row: FollowUpRequest) => !row.schedule ? 'ready' : row.schedule.publishedAt ? 'published' : 'draft';
export const followUpQuery = (after: FollowUpCursor | null, group?: string) => {
  const params = new URLSearchParams();
  if (after) params.set('after', [after.createdAt, after.sessionId, after.studentId].join('/'));
  if (group) params.set('group', group);
  return params.size ? '?' + params : '';
};

export function groupFollowUps<T>(items: readonly T[], key: (row: T) => string) {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const id = key(item);
    const group = result.get(id);
    if (group) group.push(item);
    else result.set(id, [item]);
  }
  return [...result.values()];
}
