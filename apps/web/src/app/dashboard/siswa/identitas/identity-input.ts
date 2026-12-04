export type IdentityStudent = {
  id: string; name: string; nis: string; nisn: string | null; version: string; revision: number;
};

export type IdentityChange = { studentId: string; nis: string; nisn: string; version: string; revision: number };
export type IdentityPreview = IdentityChange & { name: string; before: string | null };
export type IdentityStatus = 'pending' | 'applied' | 'rejected';

export type IdentityRoster = {
  room: { id: string; name: string };
  mode: 'propose' | 'verify';
  students: IdentityStudent[];
  pendingOverflow: boolean;
  batches: {
    id: string; status: IdentityStatus; reference: string; decisionNote: string | null;
    total: number; createdAt: string; changes?: (IdentityChange & { before: string | null })[];
  }[];
};

export function studentIdentityChange(student: IdentityStudent, nisn: string): IdentityChange {
  return { studentId: student.id, nis: student.nis, nisn, version: student.version, revision: student.revision };
}

export function readPastedNisn(text: string, students: IdentityStudent[]) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const roster = new Map(students.map(student => [student.nis, student]));
  const seenNis = new Set<string>();
  const seenNisn = new Set<string>();
  const changes: IdentityChange[] = [];
  let errors: string[] = [];
  let blank = 0;
  let unchanged = 0;
  let first = true;
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const cells = line.split('\t').map(cell => cell.trim());
    const [nis, nisn] = cells;
    const isHeader = first && cells.length === 2 && nis?.toUpperCase() === 'NIS' && nisn?.toUpperCase() === 'NISN';
    first = false;
    if (isHeader) continue;
    const row = 'Baris ' + (index + 1) + '. ';
    if (cells.length !== 2 || !nis) { errors.push(row + 'Tempel dua kolom dengan urutan NIS lalu NISN.'); continue; }
    if (seenNis.has(nis)) { errors.push(row + 'NIS muncul lebih dari satu kali.'); continue; }
    seenNis.add(nis);
    const student = roster.get(nis);
    if (!student) { errors.push(row + 'NIS tidak ditemukan pada rombel ini.'); continue; }
    if (!nisn) { blank++; continue; }
    if (!/^[0-9]{10}$/.test(nisn)) { errors.push(row + 'NISN harus 10 digit. Format kolom NISN sebagai Teks di Excel.'); continue; }
    if (seenNisn.has(nisn)) { errors.push(row + 'NISN muncul lebih dari satu kali.'); continue; }
    seenNisn.add(nisn);
    if (student.nisn === nisn) { unchanged++; continue; }
    changes.push(studentIdentityChange(student, nisn));
  }
  if (seenNis.size > 200) errors = ['Tempel maksimal 200 siswa per kelompok.'];
  return { changes, errors, blank, unchanged };
}
