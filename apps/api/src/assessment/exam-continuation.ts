import { randomUUID } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { type Prisma } from '@prisma/client';
import { z } from 'zod';
import { AnswerMapSchema, type AssessmentAnswerMap } from './assessment-contract';
import { countSavedAnswers, validateAnswersForSnapshot } from './assessment-runtime';
import type { StoredQuestionSnapshot } from './assessment-contract';

const snapshotSchema = z.object({
  responseId: z.string().uuid(),
  updatedAt: z.string().datetime(),
  lockedIds: z.array(z.string().uuid()).min(1).max(99),
}).strict();

export function continuationSnapshot(response: { id: string; answers: Prisma.JsonValue; updatedAt: Date },
  questions: StoredQuestionSnapshot[]) {
  const answers = AnswerMapSchema.safeParse(response.answers ?? {});
  if (!answers.success) return null;
  const lockedIds = questions.filter(({ id }) => answers.data[id] && countSavedAnswers({ [id]: answers.data[id] }) > 0)
    .map(({ id }) => id);
  if (lockedIds.length === 0 || lockedIds.length === questions.length) return null;
  try { validateAnswersForSnapshot(answers.data, questions); } catch { return null; }
  return { responseId: response.id, updatedAt: response.updatedAt.toISOString(), lockedIds };
}

export function continuationRead(value: Prisma.JsonValue | undefined) {
  if (value == null) return null;
  const parsed = snapshotSchema.safeParse(value);
  if (!parsed.success) throw new ConflictException('Bukti lanjutan tidak lengkap. Hubungi Panitia.');
  return parsed.data;
}

export function continuationAnswers(input: AssessmentAnswerMap, current: AssessmentAnswerMap,
  continuation: ReturnType<typeof continuationRead>) {
  if (!continuation) return input;
  const locked = Object.fromEntries(continuation.lockedIds.map(id => {
    if (Object.hasOwn(input, id)) throw new ConflictException('Jawaban sesi asal sudah terkunci.');
    const answer = current[id];
    if (!answer) throw new ConflictException('Jawaban sesi asal belum tersalin dengan lengkap.');
    return [id, answer];
  }));
  return { ...input, ...locked };
}

export async function seedContinuation(tx: Prisma.TransactionClient, studentId: string, sourceSessionId: string,
  responseId: string, continuation: NonNullable<ReturnType<typeof continuationRead>>) {
  const source = await tx.assessmentResponse.findFirst({ where: {
    id: continuation.responseId, sessionId: sourceSessionId, studentId, submittedAt: null,
    updatedAt: new Date(continuation.updatedAt), session: { status: 'completed' },
  }, select: { answers: true } });
  if (!source) throw new ConflictException('Bukti pengerjaan asal telah berubah. Hubungi Panitia.');
  const parsed = AnswerMapSchema.safeParse(source.answers);
  if (!parsed.success) throw new ConflictException('Jawaban sesi asal belum lengkap.');
  const answers: AssessmentAnswerMap = {};
  for (const id of continuation.lockedIds) {
    const answer = parsed.data[id];
    if (!answer || !countSavedAnswers({ [id]: answer })) throw new ConflictException('Jawaban sesi asal belum lengkap.');
    if (answer.type === 'essay' && answer.photoIds?.length) {
      const photos = await tx.assessmentAnswerPhoto.findMany({
        where: { id: { in: answer.photoIds }, responseId: continuation.responseId, questionId: id },
        select: { id: true, contentType: true, bytes: true, digest: true },
      });
      if (photos.length !== answer.photoIds.length) throw new ConflictException('Foto jawaban asal belum lengkap.');
      const copies = new Map(photos.map(photo => [photo.id, { ...photo, id: randomUUID(), responseId, questionId: id }]));
      await tx.assessmentAnswerPhoto.createMany({ data: [...copies.values()] });
      answers[id] = { ...answer, photoIds: answer.photoIds.map(photoId => copies.get(photoId)!.id) };
    } else {
      answers[id] = answer;
    }
  }
  return answers;
}

