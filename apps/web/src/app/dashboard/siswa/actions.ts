'use server';

import { getActionSession as getServerSession } from '@/lib/action-session';
import { authOptions } from '@/lib/auth';
import { revalidatePath } from 'next/cache';
import type { IdentityChange, IdentityPreview, IdentityRoster, IdentityStatus } from './identitas/identity-input';

const API_BASE = process.env.API_URL ?? 'http://localhost:3001';

async function fetchApi(path: string, method: string, body?: unknown) {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken) return { success: false as const, status: 401, error: 'Sesi sudah berakhir. Masuk kembali.' };

  const url = `${API_BASE}/api/v1${path}`;
  const res = await fetch(url, {
    method,
    headers: body
      ? { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessToken}` }
      : { Authorization: `Bearer ${session.accessToken}` },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: 'Unknown error' }));
    const message: unknown = err.message;
    return { success: false as const, error: typeof message === 'string' ? message :
      Array.isArray(message) ? message.map(item => typeof item === 'string' ? item : item?.message).filter(Boolean).join(' ') || 'Periksa isi formulir.' :
        'Permintaan belum dapat diproses.', status: res.status };
  }

  return { success: true as const, data: await res.json() };
}

const identityPath = '/students/identities';
export async function readIdentityRoster(classId: string) {
  const result = await fetchApi(identityPath + '/roster/' + encodeURIComponent(classId), 'GET');
  return result.success ? { success: true as const, data: result.data as IdentityRoster } : result;
}

export async function previewStudentIdentities(classId: string, changes: IdentityChange[]) {
  const result = await fetchApi(identityPath + '/' + encodeURIComponent(classId) + '/preview', 'POST', { changes });
  return result.success ? { success: true as const, data: result.data as { changes: IdentityPreview[] } } : result;
}

export async function saveStudentIdentities(classId: string, body: {
  changes: IdentityChange[]; requestId: string; reference: string;
}) {
  const result = await fetchApi(identityPath + '/' + encodeURIComponent(classId), 'POST', body);
  if (!result.success) return result;
  revalidatePath('/dashboard/rapor');
  return { success: true as const, data: result.data as { status: IdentityStatus; count: number } };
}

export async function decideStudentIdentities(classId: string, id: string, body: { action: 'approve' } | { action: 'reject'; note: string }) {
  const result = await fetchApi(identityPath + '/' + encodeURIComponent(classId) + '/proposals/' + encodeURIComponent(id), 'PATCH', body);
  if (!result.success) return result;
  revalidatePath('/dashboard/rapor');
  return { success: true as const, data: result.data as { status: IdentityStatus; count: number } };
}

export async function updateSiswa(id: string, body: Record<string, unknown>) {
  const result = await fetchApi(`/students/${id}`, 'PATCH', body);
  revalidatePath('/dashboard/siswa');
  return result;
}

export async function deleteSiswa(id: string) {
  const result = await fetchApi(`/students/${id}`, 'DELETE');
  revalidatePath('/dashboard/siswa');
  return result;
}

export async function provisionStudentAction(body: Record<string, unknown>) {
  const result = await fetchApi('/provision/students', 'POST', body);
  revalidatePath('/dashboard/siswa');
  return result;
}

export async function provisionStudentsBulkAction(rows: Record<string, unknown>[]) {
  const result = await fetchApi('/provision/students/bulk', 'POST', { students: rows });
  if (result.success) revalidatePath('/dashboard/siswa');
  return result;
}

export async function assignParentAction(studentId: string, body: Record<string, unknown>) {
  const result = await fetchApi(`/students/${studentId}/assign-parent`, 'PATCH', body);
  revalidatePath('/dashboard/siswa');
  return result;
}
