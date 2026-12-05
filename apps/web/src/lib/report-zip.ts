import { deflateRawSync } from 'node:zlib';

const checksums = Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

export function reportZip(pdfs: Buffer[]): Buffer {
  const files: Buffer[] = [];
  const entries: Buffer[] = [];
  let offset = 0;
  for (const [index, pdf] of pdfs.entries()) {
    const name = Buffer.from(`Rapor-${String(index + 1).padStart(3, '0')}.pdf`);
    const compressed = deflateRawSync(pdf);
    let crc = 0xffffffff;
    for (const byte of pdf) crc = (crc >>> 8) ^ checksums[(crc ^ byte) & 0xff]!;
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(33, 12);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(pdf.length, 22);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4, 28);
    directory.writeUInt32LE(offset, 42);
    files.push(header, name, compressed);
    entries.push(directory, name);
    offset += header.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(pdfs.length, 8);
  end.writeUInt16LE(pdfs.length, 10);
  end.writeUInt32LE(entries.reduce((size, item) => size + item.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...entries, end]);
}
