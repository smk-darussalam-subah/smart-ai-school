import type { Prisma } from '@prisma/client';

/** Only explicitly published exam periods suspend the recurring timetable. */
export const regularKbmInterruption = {
  OR: [{ type: { in: ['holiday', 'break'] } }, { type: 'exam', kbmSuspended: true }],
} satisfies Prisma.AcademicCalendarWhereInput;
