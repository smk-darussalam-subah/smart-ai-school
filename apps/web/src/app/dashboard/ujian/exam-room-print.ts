export type ExamRoomPrintView = 'roster' | 'door' | 'cards';
export type ExamRoomPrintData = {
  schoolName: string; academicYear: string; semester: number;
  rooms: { code: string; name: string; capacity: number; location: string }[];
  placements: { room: string; number: string; seat: string; name?: string; className?: string; nis?: string }[];
  agenda?: { title: string; opensAt: string; closesAt: string; patternRevision: number | null };
};

const titles: Record<ExamRoomPrintView, string> = {
  roster: 'Daftar Peserta per Ruang',
  door: 'Daftar Tempel Ruang',
  cards: 'Kartu Peserta Ujian',
};

const escape = (value: string) => value.replace(/[&<>"']/g, part => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[part] ?? part
));

export function renderExamRoomPrint(result: ExamRoomPrintData, view: ExamRoomPrintView, code = '') {
  const name = escape(result.schoolName);
  const period = escape(result.academicYear) + ' · Semester ' + result.semester;
  const rooms = result.rooms.filter(room => !code || room.code === code);
  const byRoom = new Map(rooms.map(room => [room.code, { ...room, members: result.placements.filter(row => row.room === room.code) }]));
  const records = [...byRoom.values()].flatMap(room => room.members.map(member => ({ member, room })));
  const date = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' });
  const agenda = result.agenda && escape(result.agenda.title + ' · ' +
    date.format(new Date(result.agenda.opensAt)) + ' – ' + date.format(new Date(result.agenda.closesAt)) + ' WIB');
  const notice = !result.agenda ? 'Pratinjau pembagian ruang · Cocokkan dengan jadwal resmi DIIS' :
    'Dokumen dari jadwal tersimpan' + (result.agenda.patternRevision ? ' · Pola versi ' + result.agenda.patternRevision : '');
  const header = '<header><strong>' + name + '</strong><h1>' + titles[view] + '</h1><p>' + period + '</p>' +
    (agenda ? '<p>' + agenda + '</p>' : '') + '</header>';
  const labelKey = (value: string) => value.trim().replace(/\s+/g, ' ').normalize('NFC').toLocaleUpperCase('id-ID');
  const privateIds = new Set(view === 'door' ? result.placements.flatMap(({ nis }) => nis ? [labelKey(nis)] : []) : []);
  const publicLabel = (value: string) => privateIds.has(labelKey(value)) ? '' : value;
  const cards = Array.from({ length: Math.ceil(records.length / 4) }, (_, index) =>
    '<section class="page cards">' + records.slice(index * 4, index * 4 + 4).map(({ room, member }) =>
      '<article class="card"><small>' + name + '</small><h2>Kartu Peserta Ujian</h2><p>' + period +
      '</p>' + (agenda ? '<p>' + agenda + '</p>' : '') +
      (member.number ? '<strong class="number">' + escape(member.number) + '</strong>' : '') +
      '<p class="person">' + escape(member.name ?? '') + (member.nis ? ' – NIS ' + escape(member.nis) : '') +
      '</p><dl><div><dt>Rombel</dt><dd>' + escape(member.className ?? '—') + '</dd></div><div><dt>Ruang</dt><dd>' +
      escape(room.name) + '</dd></div><div><dt>Kursi</dt><dd>' + escape(member.seat || 'Ditentukan petugas') +
      '</dd></div></dl><footer>' + notice + '</footer></article>',
    ).join('') + '</section>').join('');
  const lists = [...byRoom.values()].map(room => '<section class="page">' + header + '<h2>' + escape(room.name) +
    '</h2><p>' + room.members.length + ' peserta · ' + room.capacity + ' kursi' +
    (room.location ? ' · ' + escape(room.location) : '') + '</p><table><thead><tr><th>No. peserta</th>' +
    (view === 'roster' ? '<th>Nama peserta</th><th>NIS</th><th>Rombel</th>' : '') + '<th>Kursi</th>' +
    (view === 'roster' ? '<th>Paraf</th>' : '') + '</tr></thead><tbody>' + room.members.map(member =>
      '<tr><td>' + escape(publicLabel(member.number) || '—') + '</td>' +
      (view === 'roster' ? '<td>' + escape(member.name ?? '') + '</td><td>' + escape(member.nis ?? '—') +
        '</td><td>' + escape(member.className ?? '—') + '</td>' : '') +
      '<td>' + escape(publicLabel(member.seat) || '—') + '</td>' + (view === 'roster' ? '<td></td>' : '') + '</tr>',
    ).join('') + '</tbody></table><footer>' + notice + '</footer></section>').join('');
  return '<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    titles[view] + '</title><style>' +
    '@page{size:A4;margin:12mm}*{box-sizing:border-box}body{margin:0;color:#172e29;background:#fff;font:14px/1.45 system-ui,sans-serif}' +
    '.toolbar{padding:12px;border-bottom:1px solid #d1ded9;background:#edf6f2}button{min-height:44px;padding:6px 14px;border-radius:8px;color:white;background:#065f46;border:0;font:inherit}' +
    '.page{max-width:186mm;margin:18px auto;padding:0 12px;break-after:page}.page:last-child{break-after:auto}' +
    'header{padding:4mm 0;border-bottom:2px solid #0e624b}h1,h2,p,dd{margin:0}h1{font-size:22px}h2{font-size:18px;margin-top:4mm}' +
    'table{width:100%;border-collapse:collapse;margin-top:5mm}th,td{text-align:left;padding:6px;border-bottom:1px solid #d1ded9;overflow-wrap:anywhere}th{background:#e8f4f0}tr{break-inside:avoid}' +
    '.cards{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5mm}.card{margin:0;border:1px solid #a5beb5;border-top:4px solid #0e624b;padding:4mm;min-height:60mm;break-inside:avoid;overflow-wrap:anywhere}' +
    '.number{display:block;color:#0d5a44;font-size:16px;margin-top:3mm}.person{font-weight:700}dl{margin:2mm 0}dl div{display:grid;grid-template-columns:18mm 1fr;gap:1mm}dt,footer{color:#36574d}footer{font-size:11px;margin-top:4mm}' +
    '@media screen and (max-width:440px){.cards{grid-template-columns:1fr}}@media print{.toolbar{display:none}.page{margin:0;padding:0}thead{display:table-header-group}th,td{font-size:12px;line-height:1.35;padding:3px 5px}}' +
    '</style></head><body><div class="toolbar"></div>' + (view === 'cards' ? cards : lists) + '</body></html>';
}

export function showExamRoomPrint(popup: Window, doc: ExamRoomPrintData, view: ExamRoomPrintView, code?: string) {
  popup.document.open();
  popup.document.write(renderExamRoomPrint(doc, view, code));
  popup.document.close();
  const print = popup.document.createElement('button');
  print.textContent = 'Cetak / Simpan sebagai PDF';
  print.addEventListener('click', () => popup.print());
  popup.document.querySelector('.toolbar')?.append(print);
  popup.focus();
}
