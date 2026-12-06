import type { TeacherReportPreview } from '@/lib/teacher-capaian';
import { formatCapaian } from '@/lib/teacher-capaian';
import { schoolLogo } from './OfficialReportDocument';
import styles from './official-report.module.css';

const stateLabels = { draft: 'Draf', checked: 'Diperiksa', published: 'Diterbitkan', distributed: 'Dibagikan' };
const versionFormat = new Intl.DateTimeFormat('id-ID', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta',
});

export default function TeacherSubjectDocument({ data }: { data: TeacherReportPreview }) {
  const school = data.school;
  const logo = schoolLogo(school?.logoUrl);
  return <article className={styles.paper} aria-label="Dokumen capaian mata pelajaran">
    <header className={styles.mast}>
      <div className={styles.school}>
        {logo && <img src={logo} width={46} height={46} alt="Logo sekolah" referrerPolicy="no-referrer" />}
        <strong>{school?.name ?? 'Identitas sekolah belum tersedia'}</strong>
      </div>
      <div className={styles.contact}>
        {school?.address && <p className={styles.address}>{school.address}</p>}
        {(school?.email || school?.phone) && <p>{[school.email, school.phone].filter(Boolean).join(' · ')}</p>}
      </div>
    </header>
    <div className={styles.title}>
      <h2>Laporan Hasil Belajar</h2>
      <p>{data.status === 'draft' ? 'Cuplikan mata pelajaran dari draf' : 'Cuplikan mata pelajaran yang diampu'}</p>
      <p className={styles.draftState}>{stateLabels[data.status]} · Versi <time dateTime={data.version}>
        {versionFormat.format(new Date(data.version))} WIB
      </time></p>
    </div>
    <dl className={styles.identity}>
      <div><dt>Nama siswa</dt><dd>{data.studentName}</dd></div>
      <div><dt>Rombel</dt><dd>{data.className}</dd></div>
      <div><dt>Tahun ajaran</dt><dd>{data.academicYear}</dd></div>
      <div><dt>Semester</dt><dd>{data.semester === 1 ? 'Ganjil' : 'Genap'}</dd></div>
    </dl>
    <section className={styles.section}>
      <h3>Capaian hasil belajar</h3>
      <table className={styles.grades}>
        <colgroup><col className={styles.subjectColumn} /><col className={styles.gradeColumn} /><col /></colgroup>
        <thead><tr><th scope="col">Mata pelajaran</th><th scope="col" className={styles.grade}>Nilai akhir</th><th scope="col">Deskripsi capaian</th></tr></thead>
        <tbody>{data.subjects.map(row => <tr key={row.subject}>
          <th scope="row">{row.subject}</th><td className={styles.grade}>{formatCapaian(row.score)}</td>
          <td className={styles.description}>{row.description ?? '—'}</td>
        </tr>)}</tbody>
      </table>
    </section>
  </article>;
}
