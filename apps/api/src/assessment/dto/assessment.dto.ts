import { z } from 'zod';
import { AnswerMapSchema, QuestionSelectionListSchema } from '../assessment-contract';

const weightMaximum = z.number().min(1).max(1000);
export const weightConfigSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('auto'), maximum: weightMaximum, locked: z.record(z.string().uuid(), z.number().min(0.01).max(100)) }).strict(),
  z.object({ mode: z.literal('groups'), maximum: weightMaximum,
    essayPercent: z.number().min(0).max(100), objectivePercent: z.number().min(0).max(100) }).strict(),
]);

export const CorrectionWeightsSchema = z.object({
  version: z.string().regex(/^[a-f0-9]{64}$/),
  config: weightConfigSchema,
  reason: z.string().trim().min(5).max(500),
}).strict();
export type CorrectionWeightsDto = z.infer<typeof CorrectionWeightsSchema>;

export const CreateAssessmentSessionSchema = z
  .object({
    requestId: z.string().uuid().optional(),
    moduleId: z.string().uuid(),
    title: z.string().trim().min(3).max(255),
    type: z.enum(['diagnostik', 'formatif', 'sumatif']),
    questionSelections: QuestionSelectionListSchema,
    weightConfig: weightConfigSchema.optional(),
    gradeTarget: z.enum(['uh', 'uts', 'uas']).nullable().optional(),
    classId: z.string().uuid().nullish(),
    academicYear: z.string().regex(/^\d{4}\/\d{4}$/, 'Format: YYYY/YYYY'),
    semester: z.coerce.number().int().min(1).max(2),
    durationMinutes: z.number().int().min(1).max(300).optional(),
    randomizeOrder: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.type === 'diagnostik' && value.gradeTarget != null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gradeTarget'],
        message: 'Diagnostik tidak membuat Grade',
      });
    }
    if (value.type === 'formatif' && value.gradeTarget != null && value.gradeTarget !== 'uh') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gradeTarget'],
        message: 'Formatif harus menargetkan UH',
      });
    }
    if (value.type === 'sumatif' && value.gradeTarget !== 'uts' && value.gradeTarget !== 'uas') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['gradeTarget'],
        message: 'Sumatif wajib memilih UTS atau UAS',
      });
    }
  });
export type CreateAssessmentSessionDto = z.infer<typeof CreateAssessmentSessionSchema>;

export const UpdateAssessmentSessionSchema = z
  .object({
    title: z.string().trim().min(3).max(255).optional(),
    questionSelections: QuestionSelectionListSchema.optional(),
    gradeTarget: z.enum(['uh', 'uts', 'uas']).nullable().optional(),
    classId: z.string().uuid().nullish(),
    durationMinutes: z.number().int().min(1).max(300).optional(),
    randomizeOrder: z.boolean().optional(),
  })
  .strict();
export type UpdateAssessmentSessionDto = z.infer<typeof UpdateAssessmentSessionSchema>;

export const ListAssessmentSessionSchema = z
  .object({
    scope: z.literal('own').optional(),
    moduleId: z.string().uuid().optional(),
    status: z.enum(['draft', 'active', 'completed', 'cancelled']).optional(),
    purpose: z.enum(['regular', 'remedial']).optional(),
    type: z.enum(['diagnostik', 'formatif', 'sumatif']).optional(),
    subject: z.string().trim().min(1).max(100).optional(),
    classId: z.string().uuid().optional(),
    academicYear: z
      .string()
      .regex(/^\d{4}\/\d{4}$/)
      .optional(),
    semester: z.coerce.number().int().min(1).max(2).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type ListAssessmentSessionDto = z.infer<typeof ListAssessmentSessionSchema>;

export const FamilyRemedialQuerySchema = z
  .object({
    studentId: z.string().uuid(),
    status: z.enum(['active', 'completed']).optional(),
    academicYear: z
      .string()
      .regex(/^\d{4}\/\d{4}$/)
      .optional(),
    semester: z.coerce.number().int().min(1).max(2).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(20).default(5),
  })
  .strict();
export type FamilyRemedialQueryDto = z.infer<typeof FamilyRemedialQuerySchema>;

export const RemedialCandidatesQuerySchema = z
  .object({
    classId: z.string().uuid(),
    subject: z.string().trim().min(1).max(100),
    academicYear: z.string().regex(/^\d{4}\/\d{4}$/),
    semester: z.coerce.number().int().min(1).max(2),
    type: z.enum(['uh', 'uts', 'uas', 'praktik', 'sikap']).optional(),
    search: z.string().trim().max(100).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict();
export type RemedialCandidatesQueryDto = z.infer<typeof RemedialCandidatesQuerySchema>;

export const CreateRemedialSessionSchema = z
  .object({
    title: z.string().trim().min(3).max(255),
    sourceGradeIds: z.array(z.string().uuid()).min(1).max(100),
    questionSelections: QuestionSelectionListSchema,
    opensAt: z.string().datetime({ offset: true }).optional(),
    dueAt: z.string().datetime({ offset: true }).optional(),
    instructions: z.string().trim().max(2_000).optional(),
    durationMinutes: z.number().int().min(1).max(300).optional(),
    randomizeOrder: z.boolean().optional(),
  })
  .strict();
export type CreateRemedialSessionDto = z.infer<typeof CreateRemedialSessionSchema>;

export const UpdateRemedialSessionSchema = z
  .object({
    title: z.string().trim().min(3).max(255).optional(),
    questionSelections: QuestionSelectionListSchema.optional(),
    dueAt: z.string().datetime({ offset: true }).nullable().optional(),
    instructions: z.string().trim().max(2_000).nullable().optional(),
    durationMinutes: z.number().int().min(1).max(300).nullable().optional(),
    randomizeOrder: z.boolean().optional(),
  })
  .strict();
export type UpdateRemedialSessionDto = z.infer<typeof UpdateRemedialSessionSchema>;

export const CancelRemedialSessionSchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();
export type CancelRemedialSessionDto = z.infer<typeof CancelRemedialSessionSchema>;

export const FinalizeRemedialParticipantSchema = z
  .object({
    participantId: z.string().uuid(),
  })
  .strict();
export type FinalizeRemedialParticipantDto = z.infer<typeof FinalizeRemedialParticipantSchema>;

export const RetryRemedialParticipantSchema = z
  .object({
    participantId: z.string().uuid(),
    title: z.string().trim().min(3).max(255).optional(),
    questionSelections: QuestionSelectionListSchema,
    dueAt: z.string().datetime({ offset: true }).optional(),
    instructions: z.string().trim().max(2_000).optional(),
    durationMinutes: z.number().int().min(1).max(300).optional(),
    randomizeOrder: z.boolean().optional(),
  })
  .strict();
export type RetryRemedialParticipantDto = z.infer<typeof RetryRemedialParticipantSchema>;

export const RescheduleRemedialParticipantSchema = CreateRemedialSessionSchema.pick({
  opensAt: true, dueAt: true, durationMinutes: true, questionSelections: true,
}).required({ opensAt: true, dueAt: true, durationMinutes: true }).partial({ questionSelections: true });
export type RescheduleRemedialParticipantDto = z.infer<typeof RescheduleRemedialParticipantSchema>;

export const SubmitResponseSchema = z
  .object({
    answers: AnswerMapSchema,
    revision: z.number().int().min(0),
    mutationId: z.string().uuid(),
    deviceId: z.string().uuid().optional(),
    signals: z
      .array(
        z
          .object({
            eventId: z.string().uuid(),
            type: z.enum([
              'fullscreen_exit',
              'visibility_hidden',
              'window_blur',
              'pagehide',
              'exit_attempt',
              'offline',
              'online',
            ]),
            occurredAt: z.string().datetime({ offset: true }),
          })
          .strict(),
      )
      .max(100)
      .default([]),
  })
  .strict();
type ParsedSubmitResponseDto = z.infer<typeof SubmitResponseSchema>;
export type SubmitResponseDto = Omit<ParsedSubmitResponseDto, 'signals'> & {
  signals?: ParsedSubmitResponseDto['signals'];
};

export const ReviewLateSubmissionSchema = z
  .object({
    decision: z.enum(['accept', 'reject']),
    note: z.string().trim().min(3).max(500),
  })
  .strict();
export type ReviewLateSubmissionDto = z.infer<typeof ReviewLateSubmissionSchema>;

export const AutosaveResponseSchema = z
  .object({
    answers: AnswerMapSchema,
    revision: z.number().int().min(1),
    mutationId: z.string().uuid(),
    deviceId: z.string().uuid().optional(),
  })
  .strict();
export type AutosaveResponseDto = z.infer<typeof AutosaveResponseSchema>;

export const AssessmentRuntimeSignalSchema = z
  .object({
    eventId: z.string().uuid(),
    type: z.enum([
      'heartbeat',
      'fullscreen_exit',
      'visibility_hidden',
      'window_blur',
      'pagehide',
      'exit_attempt',
      'offline',
      'online',
    ]),
    occurredAt: z.string().datetime({ offset: true }),
  })
  .strict();
export type AssessmentRuntimeSignalDto = z.infer<typeof AssessmentRuntimeSignalSchema>;

const EssayCriteriaScoresSchema = z.record(
  z.string().min(1).max(80),
  z.number().finite().min(0).max(100),
);

export const GradeEssaySchema = z
  .object({
    questionId: z.string().uuid(),
    criteriaScores: EssayCriteriaScoresSchema,
    expectedCriteriaScores: EssayCriteriaScoresSchema.nullable().optional(),
  })
  .strict();
export type GradeEssayDto = z.infer<typeof GradeEssaySchema>;
