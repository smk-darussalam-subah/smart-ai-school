import { readPastedNisn } from '../app/dashboard/siswa/identitas/identity-input';

const version = '2026-12-04T07:00:00.000Z';
const students = [
  { id: 'a', name: 'Siswa A', nis: '0011', nisn: null, version, revision: 0 },
  { id: 'b', name: 'Siswa B', nis: '0032', nisn: '0000000005', version, revision: 1 },
];

describe('tempel NISN dari Excel', () => {
  it('mempertahankan nol awal serta menyisihkan sel kosong', () => {
    const result = readPastedNisn('\ufeffNIS\tNISN\r\n0032\t\r\n0011\t0000000003\r\n', students);
    expect(result).toEqual({
      changes: [{ studentId: 'a', nis: '0011', nisn: '0000000003', version, revision: 0 }],
      errors: [], blank: 1, unchanged: 0,
    });
  });

  it('menandai nomor ganda, NIS di luar rombel, dan angka yang sudah berubah format', () => {
    const result = readPastedNisn('0011\t0000000003\n0032\t0000000003\n0011\t0000000008\n0091\t0000000004', students);
    expect(result.errors).toEqual([
      'Baris 2. NISN muncul lebih dari satu kali.',
      'Baris 3. NIS muncul lebih dari satu kali.',
      'Baris 4. NIS tidak ditemukan pada rombel ini.',
    ]);
    expect(readPastedNisn('0011\t1E+09', students).errors).toHaveLength(1);
    expect(readPastedNisn('0011\t000000001', students).errors).toHaveLength(1);
    expect(readPastedNisn('0011,0000000003', students).errors).toHaveLength(1);
  });

  it('mengabaikan nilai resmi yang sama', () => {
    expect(readPastedNisn('0032\t0000000005', students)).toEqual({
      changes: [], errors: [], blank: 0, unchanged: 1,
    });
  });
});
