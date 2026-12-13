import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { ForbiddenException } from '@nestjs/common';
import { parseMakeupGradeSnapshot } from '../assessment/exam-makeup-grade';
import { averageScores, calculateWeightedFinalScore } from '../common/helpers/grade-final-score.helper';
import { reportDescriptions, reportSubjectScores } from './report-descriptions';

export const teacherCapaianGradeSelect = {
  id: true, studentId: true, assignmentId: true, type: true, score: true, updatedAt: true,
} as const;
type Grade = Prisma.GradeGetPayload<{ select: typeof teacherCapaianGradeSelect }>;

export function teacherCapaianGrade(grades: readonly Grade[]) {
  const byType = new Map<string, number[]>();
  for (const row of grades) {
    const values = byType.get(row.type) ?? [];
    values.push(Number(row.score));
    byType.set(row.type, values);
  }
  return {
    score: grades.length ? calculateWeightedFinalScore(byType) : null,
    components: [...byType].map(([type, scores]) => ({ type, score: averageScores(scores), count: scores.length })),
  };
}

export function teacherGradeRevision(grades: readonly Grade[]) {
  const recorded = grades.map(grade => [
    grade.id, grade.type, Number(grade.score), grade.updatedAt.toISOString(),
  ] as const).sort(([a], [b]) => a.localeCompare(b));
  return createHash('sha256').update(JSON.stringify(recorded)).digest('hex');
}

const reportStudentSelect = { id: true, user: { select: { fullName: true } } } as const;
const activeStudent = { status: 'active', deletedAt: null, user: { isActive: true, deletedAt: null } } as const;
type Period = { academicYear: string; semester: number };

export function activeCapaianSemester(db: Prisma.TransactionClient, { academicYear, semester }: Period) {
  return db.semester.findFirst({
    where: { number: semester, isActive: true, academicYear: { code: academicYear, isActive: true } },
    select: { id: true },
  });
}

export async function readTeacherCapaianDetail(
  db: Prisma.TransactionClient, teacherId: string,
  scope: Period & { assignmentId: string; studentId: string },
) {
  const { assignmentId, studentId, academicYear, semester } = scope;
  const [assignment, student, current] = await Promise.all([
    db.teachingAssignment.findFirst({
      where: { id: assignmentId, teacherId, academicYear, class: { academicYear } },
      select: { classId: true, class: { select: { isActive: true } } },
    }),
    db.student.findFirst({
      where: { id: studentId, deletedAt: null },
      select: { classId: true, status: true, user: { select: { isActive: true, deletedAt: true } } },
    }),
    activeCapaianSemester(db, scope),
  ]);
  if (!assignment || !student || (current && (!assignment.class.isActive || student.classId !== assignment.classId ||
    student.status !== 'active' || !student.user.isActive || student.user.deletedAt))) {
    throw new ForbiddenException('Rincian berada di luar penugasan atau penempatan siswa.');
  }
  const grades = await db.grade.findMany({
    where: { archivedAt: null, studentId, assignmentId, academicYear, semester },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      ...teacherCapaianGradeSelect, notes: true,
      sourceAssessmentSession: {
        select: { title: true, examSchedule: { select: { makeupOfSessionId: true } } },
      },
      examMakeupParticipants: {
        where: { studentId },
        select: { makeupGradeSnapshot: true, schedule: { select: { session: { select: { title: true } } } } },
      },
    },
  });
  return {
    ...teacherCapaianGrade(grades),
    records: grades.map(grade => {
      const makeup = grade.examMakeupParticipants.find(participant => {
        const applied = parseMakeupGradeSnapshot(participant.makeupGradeSnapshot)?.applied;
        return applied?.gradeVersion === grade.updatedAt.toISOString() && applied.finalScore === Number(grade.score);
      });
      return {
        id: grade.id, type: grade.type, score: Number(grade.score), notes: grade.notes,
        title: makeup?.schedule.session.title ?? grade.sourceAssessmentSession?.title ?? null,
        makeup: Boolean(makeup || grade.sourceAssessmentSession?.examSchedule?.makeupOfSessionId),
      };
    }),
  };
}

export async function readTeacherCapaian(
  db: Prisma.TransactionClient, teacherId: string,
  scope: { academicYear: string; semester: number; classId?: string }, canReadReport: boolean,
) {
  const { academicYear, semester, classId } = scope;
  const current = await activeCapaianSemester(db, scope);
  const assignments = await db.teachingAssignment.findMany({
    where: { teacherId, academicYear, ...(classId ? { classId } : {}), class: { academicYear, ...(current ? { isActive: true } : {}) } },
    select: { id: true, classId: true, subject: true, class: { select: { name: true, isActive: true } } },
    orderBy: [{ class: { name: 'asc' } }, { subject: 'asc' }, { id: 'asc' }],
  });
  if (classId && !assignments.length) throw new ForbiddenException('Rombel berada di luar penugasan Anda.');
  if (!assignments.length) return [];
  const assignmentIds = assignments.map(item => item.id);
  const groups = new Map<string, {
    id: string; name: string; isActive: boolean; assignments: typeof assignments;
    students: Map<string, string>;
  }>();
  for (const assignment of assignments) {
    const group = groups.get(assignment.classId) ?? {
      id: assignment.classId, name: assignment.class.name, isActive: assignment.class.isActive,
      assignments: [], students: new Map<string, string>(),
    };
    group.assignments.push(assignment);
    groups.set(group.id, group);
  }
  const groupIds = [...groups.keys()];
  const [roster, rawGrades, reports] = await Promise.all([
    current ? db.student.findMany({
      where: { ...activeStudent, classId: { in: [...groups.values()].filter(group => group.isActive).map(group => group.id) } },
      select: { ...reportStudentSelect, classId: true },
    }) : [],
    db.grade.findMany({
      where: { archivedAt: null, academicYear, semester, assignmentId: { in: assignmentIds },
        student: current ? activeStudent : { deletedAt: null } },
      select: { ...teacherCapaianGradeSelect, student: { select: { ...reportStudentSelect, classId: true } } },
    }),
    canReadReport ? db.reportCard.findMany({
      where: { academicYear, semester, classId: { in: groupIds }, student: { deletedAt: null } },
      select: { id: true, classId: true, studentId: true, status: true, updatedAt: true, grades: true, attendance: true,
        studentNameSnapshot: true, student: { select: reportStudentSelect } },
    }) : [],
  ]);
  for (const student of roster) if (student.classId) groups.get(student.classId)?.students.set(student.id, student.user.fullName);
  const assignmentClass = new Map(assignments.map(assignment => [assignment.id, assignment.classId]));
  const reportByStudent = new Map(reports.map(report => [report.studentId, report]));
  const matchingGrades = new Map<string, Grade[]>();
  for (const grade of rawGrades) {
    const group = groups.get(assignmentClass.get(grade.assignmentId) ?? '');
    if (!group || (current && (!group.isActive || grade.student.classId !== group.id))) continue;
    if (!current) {
      const report = reportByStudent.get(grade.studentId);
      if (report && report.classId !== group.id) continue;
      group.students.set(grade.studentId, report?.studentNameSnapshot ?? grade.student.user.fullName);
    }
    const key = `${grade.assignmentId}:${grade.studentId}`;
    const rows = matchingGrades.get(key) ?? [];
    rows.push(grade);
    matchingGrades.set(key, rows);
  }
  if (!current) for (const report of reports) groups.get(report.classId)?.students.set(
    report.studentId, report.studentNameSnapshot ?? report.student.user.fullName);

  return [...groups.values()].map(group => ({
    id: group.id,
    name: group.name,
    subjects: group.assignments.map(({ subject }) => subject),
    students: [...group.students].sort((a, b) => a[1].localeCompare(b[1], 'id') || a[0].localeCompare(b[0])).map(([id, name]) => {
      const report = reportByStudent.get(id);
      const matchingReport = report?.classId === group.id ? report : null;
      const scores = matchingReport ? reportSubjectScores(matchingReport.grades) : new Map<string, number>();
      const descriptions = matchingReport
        ? new Map(reportDescriptions(matchingReport.attendance).map(entry => [entry.subject, entry.text]))
        : new Map<string, string>();
      return {
        id,
        name,
        report: matchingReport ? {
          id: matchingReport.id, status: matchingReport.status, version: matchingReport.updatedAt.toISOString(),
          editable: Boolean(current && group.isActive && matchingReport.status === 'draft'),
        } : null,
        cells: group.assignments.map(({ id: assignmentId, subject }) => {
          const { score, components } = teacherCapaianGrade(matchingGrades.get(`${assignmentId}:${id}`) ?? []);
          return { subject, assignmentId, score, componentCount: components.length,
            reportScore: scores.get(subject) ?? null, description: descriptions.get(subject) ?? null };
        }),
      };
    }),
  }));
}
