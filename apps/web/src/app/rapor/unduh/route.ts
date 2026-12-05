import { NextRequest } from 'next/server';
import {
  readOfficialPrintPage, renderOfficialReportPdf, reportDocumentQuery, reportPdfConfiguration, ReportRendererBusy,
} from '@/lib/report-pdf-renderer';

export const runtime = 'nodejs';
const noStore = { 'Cache-Control': 'private, no-store' };

export async function GET(request: NextRequest) {
  const search = request.nextUrl.searchParams;
  if (!reportDocumentQuery.uuid.test(search.get('reportId') ?? '') ||
      !reportDocumentQuery.uuid.test(search.get('studentId') ?? '') ||
      !reportDocumentQuery.year.test(search.get('year') ?? '') ||
      !reportDocumentQuery.version.test(search.get('version') ?? '') || !['1', '2'].includes(search.get('semester') ?? '')) {
    return Response.json({ message: 'Rapor yang dipilih tidak valid.' }, { status: 400, headers: noStore });
  }
  if (!reportPdfConfiguration()) return Response.json({ message: 'Unduhan PDF belum tersedia.' }, { status: 503, headers: noStore });
  const cookie = request.headers.get('cookie');
  if (!cookie) return Response.json({ message: 'Silakan masuk kembali.' }, { status: 401, headers: noStore });
  const params = new URLSearchParams();
  for (const name of ['reportId', 'studentId', 'year', 'semester', 'version']) params.set(name, search.get(name)!);
  try {
    const pdf = await renderOfficialReportPdf(params, cookie);
    await readOfficialPrintPage(params, cookie);
    return new Response(new Uint8Array(pdf), { headers: { ...noStore, 'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Rapor.pdf"' } });
  } catch (error) {
    if (error instanceof ReportRendererBusy) {
      return Response.json({ message: 'Unduhan rapor sedang sibuk. Coba lagi beberapa detik.' },
        { status: 429, headers: { ...noStore, 'Retry-After': '5' } });
    }
    return Response.json({ message: 'Rapor belum dapat diunduh. Periksa versi dan akses lalu coba lagi.' },
      { status: 409, headers: noStore });
  }
}
