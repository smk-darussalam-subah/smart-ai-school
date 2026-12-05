import { z } from 'zod';

const IdentityChange = z.object({
  studentId: z.string().uuid(),
  nis: z.string().trim().min(1).max(20),
  nisn: z.string().trim().regex(/^[0-9]{10}$/, 'NISN harus berupa 10 digit angka.'),
  version: z.string().datetime(),
  revision: z.number().int().nonnegative(),
}).strict();

export const IdentityRows = z.object({ changes: z.array(IdentityChange).min(1).max(200) }).strict();
export const SaveIdentityBatch = IdentityRows.extend({
  requestId: z.string().uuid(),
  reference: z.string().trim().min(3).max(250),
});
export const DecideIdentityBatch = z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve') }).strict(),
  z.object({ action: z.literal('reject'), note: z.string().trim().min(3).max(250) }).strict(),
]);

export const IdentityBatchHistory = z.array(IdentityChange.extend({
  before: z.string().regex(/^[0-9]{10}$/).nullable(),
})).min(1).max(200);

export type IdentityRows = z.infer<typeof IdentityRows>;
export type SaveIdentityBatch = z.infer<typeof SaveIdentityBatch>;
export type DecideIdentityBatch = z.infer<typeof DecideIdentityBatch>;
export type IdentityBatchHistory = z.infer<typeof IdentityBatchHistory>;
