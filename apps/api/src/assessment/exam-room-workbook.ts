import { BadRequestException } from '@nestjs/common';
import readXlsxFile from 'read-excel-file/node';
import { guardXlsx } from '../scheduling/scheduling-import-parser';
import { IMPORT_MAX_BYTES } from '../scheduling/dto/scheduling-import.dto';

export const roomWorkbookHeaders = ['Kode Ruang', 'Nama Ruang', 'Kapasitas', 'Lokasi'];
export const participantWorkbookHeaders = ['No. Peserta', 'Rombel', 'NIS', 'Nama Peserta', 'Kode Ruang', 'No. Kursi'];
export const roomWorkbookKey = (value: string) => value.trim().replace(/\s+/g, ' ').normalize('NFC').toLocaleUpperCase('id-ID');

type Room = { code: string; name: string; capacity: number; location: string };
type Member = { source: string; number: string; className: string; nis: string; name: string; room: string; seat: string };
type Workbook = { rooms: Room[]; members: Member[] };
type Sheet = { sheet: string; data: unknown[][] };

function fail(message: string): never {
  throw new BadRequestException(message);
}

function label(cell: unknown, source: string, max: number): string {
  if (cell == null) return '';
  if (typeof cell !== 'string' || cell.trim().length > max || [...cell].some(char => char.charCodeAt(0) < 32))
    fail(source + ': gunakan teks pada kolom ini.');
  return cell.trim();
}

function dataRows(sheet: Sheet, headers: string[]) {
  const header = sheet.data.findIndex(row => headers.every(header => row.includes(header)));
  if (header < 0) fail('Kolom pada lembar ' + sheet.sheet + ' belum sesuai template.');
  const columns = headers.map(value => sheet.data[header]!.indexOf(value));
  if (headers.some((value, index) => columns[index] !== sheet.data[header]!.lastIndexOf(value)))
    fail('Kolom pada lembar ' + sheet.sheet + ' tercantum dua kali.');
  return sheet.data.slice(header + 1).flatMap((row, index) => {
    if (row.every(cell => cell == null || cell === '')) return [];
    return [{ source: sheet.sheet + ' baris ' + (header + index + 2), cells: columns.map(column => row[column]) }];
  });
}

export async function readRoomWorkbook(content: string): Promise<Workbook> {
  const bytes = Buffer.from(content, 'base64');
  if (!bytes.length || bytes.length > IMPORT_MAX_BYTES || bytes.toString('base64') !== content)
    fail('Pilih Excel .xlsx yang berukuran maksimal 512 KB.');
  if (bytes.subarray(0, 8).toString('hex') === 'd0cf11e0a1b11ae1')
    fail('Buka berkas .xls di Excel, lalu gunakan Simpan Sebagai .xlsx atau pindahkan daftar ke template Ruang Ujian.');
  guardXlsx(bytes);
  let sheets: Sheet[];
  try {
    sheets = await readXlsxFile(bytes, { trim: false });
  } catch {
    return fail('Isi Excel tidak dapat dibaca.');
  }
  const roomSheet = sheets.find(({ sheet }) => roomWorkbookKey(sheet) === 'RUANG');
  const memberSheet = sheets.find(({ sheet }) => roomWorkbookKey(sheet) === 'PESERTA');
  if (!roomSheet || !memberSheet)
    fail('Salin data DAFTAR PESERTA HP dan LAB ke lembar RUANG dan PESERTA pada template. Isi kapasitas tiap ruang.');
  const rooms = dataRows(roomSheet, roomWorkbookHeaders).map(({ source, cells }) => {
    const code = roomWorkbookKey(label(cells[0], source, 32));
    const name = label(cells[1], source, 80);
    const capacity = cells[2];
    if (!code || !name || typeof capacity !== 'number' || !Number.isInteger(capacity) || capacity < 1 || capacity > 500)
      fail(source + ': isi kode, nama, dan kapasitas antara 1 dan 500.');
    return { code, name, capacity, location: label(cells[3], source, 80) };
  });
  if (!rooms.length || rooms.length > 30) fail('Isi 1 sampai 30 ruang.');
  const roomByCode = new Map(rooms.map(room => [room.code, room]));
  if (roomByCode.size !== rooms.length || new Set(rooms.map(({ name }) => roomWorkbookKey(name))).size !== rooms.length)
    fail('Kode dan nama ruang harus unik.');
  const members = dataRows(memberSheet, participantWorkbookHeaders).map(({ source, cells }) => {
    const number = label(cells[0], source, 64);
    const className = label(cells[1], source, 64);
    const nis = label(cells[2], source, 20);
    const name = label(cells[3], source, 120);
    const room = roomWorkbookKey(label(cells[4], source, 32));
    const seat = cells[5] == null ? '' : label(
      typeof cells[5] === 'number' && Number.isSafeInteger(cells[5]) && cells[5] > 0 ? String(cells[5]) : cells[5], source, 16);
    if (!number || !className || (!nis && !name) || !roomByCode.has(room))
      fail(source + ': isi nomor, rombel, identitas peserta, dan kode ruang dari lembar RUANG.');
    return { source, number, className, nis, name, room, seat };
  });
  if (!members.length || members.length > 500) fail('Isi 1 sampai 500 peserta.');
  const numbers = new Set<string>();
  const seats = new Set<string>();
  const count = new Map<string, number>();
  for (const { number, room, seat, source } of members) {
    const numberKey = roomWorkbookKey(number);
    const seatKey = JSON.stringify([room, roomWorkbookKey(seat)]);
    const occupied = (count.get(room) ?? 0) + 1;
    if (numbers.has(numberKey) || (seat && seats.has(seatKey))) fail(source + ': nomor peserta atau kursi sudah dipakai.');
    if (occupied > roomByCode.get(room)!.capacity) fail(source + ': jumlah peserta melebihi kapasitas ruang.');
    numbers.add(numberKey);
    if (seat) seats.add(seatKey);
    count.set(room, occupied);
  }
  return { rooms, members };
}
