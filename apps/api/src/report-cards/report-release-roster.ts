import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export async function lockReportReleaseClass(tx: Prisma.TransactionClient, classId: string) {
  await tx.$queryRaw(Prisma.sql`SELECT id FROM academic.classes WHERE id = ${classId}::uuid FOR SHARE`);
}

export async function lockReportReleaseStudent(tx: Prisma.TransactionClient, studentId: string) {
  // A roster update can already hold the student while waiting for our class lock.
  try {
    await tx.$queryRaw(Prisma.sql`SELECT id FROM student.students WHERE id = ${studentId}::uuid FOR SHARE NOWAIT`);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2010' || error.meta?.code !== '55P03') {
      throw error;
    }
    throw new ServiceUnavailableException('Data peserta sedang diperbarui. Coba lagi setelah pembaruan selesai.');
  }
}

export async function assertReportReleaseRoster(tx: Prisma.TransactionClient,
  period: { classId: string; academicYear: string; semester: number },
) {
  const missing = await tx.student.count({ where: {
    classId: period.classId, deletedAt: null, status: 'active',
    user: { isActive: true, deletedAt: null },
    reportCards: { none: { classId: period.classId, academicYear: period.academicYear, semester: period.semester } },
  } });
  if (missing) throw new ConflictException(
    `${missing} siswa aktif belum memiliki draf rapor pada rombel dan semester ini. Buka Pemeriksaan rapor dan minta Wali Kelas melengkapi draf.`,
  );
}
