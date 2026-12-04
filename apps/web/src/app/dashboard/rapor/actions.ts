'use server';

import { getActionSession as getServerSession } from '@/lib/action-session';
import { authOptions } from '@/lib/auth';
import { revalidatePath } from 'next/cache';
import type { DescriptionOptions } from './_components/ReportDescriptionEditor';

const API_BASE = process.env.API_URL ?? 'http://localhost:3001';
const PATH = '/dashboard/rapor';

async function fetchApi(path: string, method: string, body?: unknown) {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken) throw new Error('Unauthorized');
  const res = await fetch(`${API_BASE}/api/v1${path}`, {
    method,
    headers: body
      ? { 'Content-Type': 'application/json', Authorization: `Bearer ${session.accessToken}` }
      : { Authorization: `Bearer ${session.accessToken}` },
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ message: 'Unknown error' }));
    const message = Array.isArray(err.message)
      ? err.message.map((m: { message?: string }) => m.message ?? String(m)).join(', ')
      : err.message || 'Request failed';
    return { success: false as const, error: message as string, status: res.status };
  }
  if (method !== 'GET') revalidatePath(PATH);
  return { success: true as const, data: (await res.json()) as unknown };
}

export async function readReportDescriptions(id: string) {
  const result = await fetchApi('/report-cards/' + encodeURIComponent(id) + '/descriptions', 'GET');
  return result.success ? { ...result, data: result.data as DescriptionOptions } : result;
}

export async function saveReportDescription(id: string, body: {
  subject: string; text: string; reason: string; expectedUpdatedAt: string;
  source: { moduleId: string; version: string; objectiveIndex: number } | null;
}) {
  return fetchApi('/report-cards/' + encodeURIComponent(id) + '/descriptions', 'PATCH', body);
}

export async function generateReports(body: Record<string, unknown>) {
  return fetchApi('/report-cards/generate', 'POST', body);
}
export async function transitionReport(id: string, action: string, reason?: string, expectedUpdatedAt?: string, acknowledgeWarnings?: boolean) {
  return fetchApi(`/report-cards/${id}/status`, 'PATCH', { action, reason, expectedUpdatedAt, acknowledgeWarnings });
}
export async function recoverReport(id: string, reason: string, incidentReference: string) {
  return fetchApi(`/report-cards/${id}/recovery`, 'PATCH', { reason, incidentReference });
}
export async function updateReportNotes(id: string, notes: string | null, expectedUpdatedAt: string) {
  return fetchApi(`/report-cards/${id}/notes`, 'PATCH', { notes, expectedUpdatedAt });
}
