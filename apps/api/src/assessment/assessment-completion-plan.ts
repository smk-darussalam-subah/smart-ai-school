import { ConflictException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { z } from 'zod';

export const AssessmentCompletionConfirmationSchema = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

const impactKinds = ['new', 'unchanged', 'updated', 'manual', 'conflict'] as const;
type ImpactKind = (typeof impactKinds)[number];
type Participant = { studentId: string; name: string; rosterRevision: string };
type ImpactRow = {
  studentId: string;
  name: string;
  kind: ImpactKind;
  current: number | null;
  proposed: number | null;
  reason?: string;
};

export class AssessmentCompletionPlan {
  private readonly roster: Map<string, Participant>;
  private readonly rows: ImpactRow[] = [];
  private readonly evidence: unknown[];

  constructor(
    sessionEvidence: unknown,
    participants: Participant[],
    readonly notSubmitted: number,
    readonly readOnly: boolean,
  ) {
    this.roster = new Map(participants.map(row => [row.studentId, row]));
    this.evidence = [sessionEvidence, participants.map(row => [row.studentId, row.rosterRevision])];
  }

  includes(studentId: string) {
    return this.roster.has(studentId);
  }

  recordEvidence(value: unknown) {
    this.evidence.push(value);
  }

  add(studentId: string, kind: ImpactKind, current: number | null, proposed: number | null, reason?: string) {
    this.rows.push({ studentId, name: this.roster.get(studentId)?.name ?? 'Peserta di luar daftar',
      kind, current, proposed, ...(reason ? { reason } : {}) });
  }

  snapshot() {
    const version = createHash('sha256').update(JSON.stringify(this.evidence)).digest('hex');
    const counts = { new: 0, unchanged: 0, updated: 0, manual: 0, conflict: 0 };
    for (const row of this.rows) counts[row.kind]++;
    return { version, counts, rows: this.rows, notSubmitted: this.notSubmitted };
  }

  assertConfirmation(expectedVersion: string, saveOtherParticipants = false) {
    const snapshot = this.snapshot();
    if (snapshot.version !== expectedVersion) {
      throw new ConflictException('Data peserta atau nilai berubah. Muat ulang pratinjau dan periksa kembali.');
    }
    if (!saveOtherParticipants && snapshot.counts.conflict > 0) {
      throw new ConflictException('Ada nilai resmi atau penugasan yang bentrok. Periksa rincian sebelum finalisasi.');
    }
  }
}
