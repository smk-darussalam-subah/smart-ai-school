import type { OfficialReportSections } from '../../akademik/actions';
import { readReportJpAnnex } from '@/lib/report-jp-annex';
import styles from './official-report.module.css';
import { reportAverage } from './report-score';

const number = new Intl.NumberFormat('id-ID', { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('id-ID', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Jakarta' });

function signingPlaceForDisplay(value?: string | null, issuedDate?: string | null) {
  const place = value?.trim();
  if (!place || !issuedDate) return { place };
  // Older documents stored "place, date" in the place field.
  const datedPlace = /^(.*),\s*(\d{1,2}\s+\p{L}+\s+\d{4})$/u.exec(place);
  if (!datedPlace) return { place };
  const [, location, legacyDate] = datedPlace;
  return legacyDate?.replace(/\s+/g, ' ') === issuedDate
    ? { place: location?.trim() }
    : { separateSigningPlace: place };
}

export function schoolLogo(value?: string | null) {
  if (!value) return null;
  if (/^\/(?![\\/])[\w./%-]+$/.test(value)) return value;
  try {
    const url = new URL(value);
    if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
    const isBundledSchoolLogo = url.pathname === '/landing/logo-smk.png' && !url.search && !url.hash
      && (url.origin === 'https://smkdarussalamsubah.sch.id' || url.origin === 'https://staging.smkdarussalamsubah.sch.id');
    // Use the same bundled asset in browser previews and in the loopback-only PDF renderer.
    return isBundledSchoolLogo ? url.pathname : url.toString();
  } catch {
    return null;
  }
}

export default function OfficialReportDocument({ data, studentId }: { data: OfficialReportSections; studentId: string }) {
  const { identity, approval, document } = data;
  const grades = data.subjects ?? [];
  const school = document?.school;
  const schoolName = school?.name?.trim();
  const tagline = schoolName?.toLowerCase() === 'smk darussalam subah' ? 'Sekolah Industri Berbasis Pesantren' : null;
  const logo = schoolLogo(school?.logoUrl);
  const read = readReportJpAnnex(data.attendance.jp, {
    studentId, classId: identity.classId, academicYear: approval.schoolYear, semester: approval.semester,
  });
  const jp = read.state === 'ready' ? read.data.totals : null;
  const average = reportAverage(grades.map(grade => grade.score));
  const official = data.snapshotStatus === 'distributed' || data.snapshotStatus === 'published';
  const issuedAt = official && approval.approvedAt && Number.isFinite(Date.parse(approval.approvedAt)) ? approval.approvedAt : null;
  const issuedDate = issuedAt ? date.format(new Date(issuedAt)) : null;
  const { place: signingPlace, separateSigningPlace } = signingPlaceForDisplay(document?.signingPlace, issuedDate);
  const identities = [
    ['Nama peserta didik', identity.studentName], ['Rombel', approval.className],
    ['NIS', identity.nis], ['NISN', document?.nisn],
    ['Orang tua/wali', document?.parentName], ['Wali Kelas', approval.homeroomTeacher],
    ['Tahun ajaran', approval.schoolYear], ['Semester', approval.semester === 1 ? 'Ganjil' : 'Genap'],
  ];
  return <article className={styles.paper} aria-label="Naskah rapor">
    <header className={styles.mast}>
      <div className={styles.school}>
        {logo && <img src={logo} width={46} height={46} alt="Logo sekolah" referrerPolicy="no-referrer" />}
        <div>
          <strong>{schoolName || 'Identitas sekolah belum tersedia'}</strong>
          {tagline && <em className={styles.tagline}>{tagline}</em>}
        </div>
      </div>
      <div className={styles.contact}>
        {school?.address && <p className={styles.address}>{school.address}</p>}
        {(school?.email || school?.phone) && <p>{[school.email, school.phone].filter(Boolean).join(' · ')}</p>}
        {school?.website && <p>{school.website}</p>}
      </div>
    </header>
    <div className={styles.title}>
      <h2>Laporan Hasil Belajar</h2>
      {schoolName && <p>{schoolName}</p>}
      {!official && <p className={styles.draftState}>Pratinjau draf</p>}
    </div>
    <dl className={styles.identity}>
      {identities.map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value || 'Belum tersedia'}</dd></div>)}
    </dl>

    <section className={styles.section}>
      <h3>Capaian hasil belajar</h3>
      {grades.length ? <>
        <table className={styles.grades}>
          <colgroup><col className={styles.subjectColumn} /><col className={styles.gradeColumn} /><col /></colgroup>
          <thead><tr><th scope="col">Mata pelajaran</th><th scope="col" className={styles.grade}>Nilai akhir</th><th scope="col">Deskripsi capaian</th></tr></thead>
          <tbody>{grades.map(grade => <tr key={grade.subject}>
            <th scope="row">{grade.subject}</th>
            <td className={styles.grade}>{number.format(grade.score)}</td>
            <td className={styles.description}>{grade.description || '—'}</td>
          </tr>)}</tbody>
          {average && <tfoot><tr>
            <th scope="row">Rata-rata <span className={styles.averageScope}>{grades.length} mapel</span></th>
            <td className={styles.grade}>{average.display}</td>
            <td><span>{average.words}</span><span className={styles.category}>{data.development.academic}</span></td>
          </tr></tfoot>}
        </table>
      </> : <p>Nilai akhir belum tersedia.</p>}
    </section>

    <div className={styles.summary}>
      <section className={styles.entry}>
        <h3>Kokurikuler</h3>
        {document?.cocurricular ? <div className={styles.cocurricular}>
          {document.cocurricular.description && <p className={styles.status}>{document.cocurricular.description}</p>}
          <div className={styles.cocurricularScore}><strong>{number.format(document.cocurricular.score)}</strong><span>/100</span></div>
        </div> : <p className={styles.status}>--</p>}
      </section>
      <section className={styles.entry}>
        <h3>Kehadiran</h3>
        {jp && jp.recorded > 0
          ? <><strong className={styles.score}>{number.format(jp.hadir / jp.recorded * 100)}%</strong>
            <p>{jp.hadir} JP/{jp.recorded} JP tercatat{jp.unknown > 0 ? ' · Sementara' : ''}</p>
            <p className={styles.status}>Kelengkapan {jp.recorded}/{jp.expected} JP</p></>
          : <p className={styles.status}>{jp ? 'Belum ada JP tercatat' : 'Lampiran kehadiran JP belum tersedia'}</p>}
      </section>
    </div>

    {data.notes && <section className={styles.section}><h3>Catatan Wali Kelas</h3><p className={styles.notes}>{data.notes}</p></section>}
    <footer className={styles.sign} aria-label="Tanda tangan rapor">
      {official && <p className={styles.issuedDate}>
        {issuedAt ? <>
          {separateSigningPlace && <span>{separateSigningPlace} · </span>}
          Tanggal terbit: {signingPlace && <span>{signingPlace}, </span>}
          <time dateTime={issuedAt}>{issuedDate}</time>
        </> : <>{signingPlace && <span>{signingPlace} · </span>}Tanggal terbit belum tercatat</>}
      </p>}
      <div className={styles.signers}>
        <div><span>Orang Tua/Wali</span><strong>{document?.parentName || 'Belum tersedia'}</strong></div>
        <div><span>Wali Kelas</span><strong>{approval.homeroomTeacher || 'Belum tersedia'}</strong></div>
        <div><span>Kepala Sekolah</span><strong>{official ? approval.principal || 'Belum tersedia' : school?.headmasterName ?? 'Menunggu pengesahan'}</strong></div>
      </div>
    </footer>
  </article>;
}
