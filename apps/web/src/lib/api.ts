// =============================================================================
// API client — server-side fetch ke NestJS backend dengan Bearer token.
// Digunakan di Server Components; JANGAN pakai di client components.
// Gunakan /api/backend/* rewrite untuk fetch dari client.
// =============================================================================

import { redirect } from 'next/navigation';
import { rateLimitMessage } from './rate-limit';
import { isPublicAcademicCatalog, publicAcademicCatalog, invalidatePublicAcademicCatalog } from './public-academic-catalog';

const API_BASE = process.env.API_URL ?? 'http://localhost:3001';

// ── Shared types ──────────────────────────────────────────────────────────────

export interface StudentRef {
  id: string;
  nis: string;
  user: { fullName: string };
}

export interface GradeItem {
  id: string;
  studentId: string;
  semester: number;
  academicYear: string;
  score: string; // Prisma Decimal serialized as string
  type: 'uts' | 'uh' | 'uas' | 'praktik' | 'sikap';
  examImprovement?: { original: number; raw: number; threshold: number; officialAtFinalization: number };
  createdAt?: string;
  updatedAt?: string;
  archivedAt?: string | null;
  archiveReason?: string | null;
  sourceAssessmentSession?: { title: string; examSchedule: { makeupOfSessionId: string | null } | null } | null;
  gradeHistory?: { title: string; at: string | null; raw: number | string | null; effective: number | string | null; status: string }[];
  notes: string | null;
  student: StudentRef;
  assignment: {
    id?: string;
    teacherId?: string;
    subject: string;
    classId: string;
    academicYear: string;
    class: { id: string; name: string };
  };
}

export interface AttendanceItem {
  id: string;
  studentId: string;
  classId: string;
  date: string;
  status: 'hadir' | 'izin' | 'sakit' | 'alpha';
  notes: string | null;
  student: StudentRef;
  class: { id: string; name: string; majorCode: string };
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
}

// ── Knowledge Base types ──────────────────────────────────────────────────────

export interface KnowledgeListItem {
  id: string;
  title: string;
  category: string;
  isActive: boolean;
  hasEmbedding: boolean;
  createdBy: string | null;
  publishedBy: string | null;
  publishedAt: string | null;
  createdAt: string;
}

export interface KnowledgeDetail extends KnowledgeListItem {
  content: string;
  source: string;
  updatedAt: string;
}

export interface BackfillResult {
  total: number;
  success: number;
  failed: number;
}

export type ApiFetchResult<T> =
  | { status: 'success'; data: T; httpStatus: number }
  | {
      status: 'forbidden' | 'notFound' | 'unavailable' | 'requestError';
      httpStatus?: number;
      message: string;
    };

// ── Fetch helper ──────────────────────────────────────────────────────────────

/**
 * Server-side fetch ke API dengan Bearer token.
 * T2-05: Pada 401 (token expired/invalid) → redirect ke /login?reason=session.
 * Mengembalikan null jika gagal (403, 404, 5xx, network error).
 * Caller bertanggung jawab menangani null sebagai empty state.
 */
export async function apiFetch<T>(
  path: string,
  token: string,
  params?: Record<string, string>,
): Promise<T | null> {
  const url = new URL(`/api/v1${path}`, API_BASE);
  if (params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }

  try {
    if (isPublicAcademicCatalog(url)) {
      return await publicAcademicCatalog.read(url, async (signal) => {
        // These exact endpoints are @Public; omit account-specific credentials
        // rather than accidentally sharing an authenticated response.
        const response = await fetch(url.toString(), { cache: 'no-store', signal });
        return response.ok ? response.json() as Promise<unknown> : null;
      }) as T | null;
    }
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store', // data absensi/nilai harus selalu fresh
    });

    if (!res.ok) {
      // T2-05: 401 → redirect ke login (bukan silent empty state)
      if (res.status === 401) {
        redirect('/login?reason=session');
      }
      if (process.env.NODE_ENV === 'development') console.error(`[apiFetch] ${res.status} ${path}`);
      return null;
    }
    return res.json() as Promise<T>;
  } catch (err) {
    // redirect() throws a NEXT_REDIRECT error — re-throw it, jangan swallow
    if (isNextRedirectError(err)) throw err;
    if (process.env.NODE_ENV === 'development') console.error(`[apiFetch] network error ${path}:`, err);
    return null;
  }
}

function isNextRedirectError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const digest = 'digest' in error ? String((error as { digest?: unknown }).digest ?? '') : '';
  return error.message === 'NEXT_REDIRECT' || digest.startsWith('NEXT_REDIRECT');
}

async function parseBody(res: Response): Promise<{ value: unknown; malformedJson: boolean; emptyBody: boolean }> {
  const text = await res.text().catch(() => '');
  if (!text.trim()) return { value: null, malformedJson: false, emptyBody: true };
  try {
    return { value: JSON.parse(text), malformedJson: false, emptyBody: false };
  } catch {
    return { value: null, malformedJson: true, emptyBody: false };
  }
}

export async function apiFetchResult<T>(
  path: string,
  token: string,
  params?: Record<string, string>,
): Promise<ApiFetchResult<T>> {
  const url = new URL(`/api/v1${path}`, API_BASE);
  if (params) {
    Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v));
  }

  try {
    const res = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });

    if (res.status === 401) {
      redirect('/login?reason=session');
    }

    const parsedBody = await parseBody(res);
    const body = parsedBody.value;
    if (!res.ok) {
      const message = apiErrorMessage(body, res.status >= 500
        ? 'Server belum dapat memuat data. Coba lagi.'
        : 'Permintaan tidak dapat diproses.');
      if (res.status === 429) return { status: 'unavailable', httpStatus: 429, message: rateLimitMessage(res.headers) };
      if (res.status === 403) return { status: 'forbidden', httpStatus: res.status, message };
      if (res.status === 404) return { status: 'notFound', httpStatus: res.status, message };
      if (res.status >= 500) return { status: 'unavailable', httpStatus: res.status, message };
      return { status: 'requestError', httpStatus: res.status, message };
    }

    if (parsedBody.malformedJson || parsedBody.emptyBody) {
      return { status: 'unavailable', httpStatus: res.status, message: 'Respons server tidak valid. Coba lagi.' };
    }

    return { status: 'success', httpStatus: res.status, data: body as T };
  } catch (err) {
    if (isNextRedirectError(err)) throw err;
    if (process.env.NODE_ENV === 'development') console.error(`[apiFetchResult] network error ${path}:`, err);
    return { status: 'unavailable', message: 'Koneksi ke server gagal. Coba lagi.' };
  }
}

/**
 * Server-side POST/PUT/PATCH/DELETE ke API dengan Bearer token.
 * apiFetch hanya mendukung GET (3rd param = query params).
 * Gunakan apiMutate untuk mutation requests dengan body.
 */
export async function apiMutate<T>(
  path: string,
  token: string,
  options: { method: 'POST' | 'PUT' | 'PATCH' | 'DELETE'; body?: unknown },
): Promise<T | null> {
  const url = `${API_BASE}/api/v1${path}`;

  try {
    const res = await fetch(url, {
      method: options.method,
      headers: options.body
        ? { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }
        : { Authorization: `Bearer ${token}` },
      body: options.body ? JSON.stringify(options.body) : undefined,
      cache: 'no-store',
    });

    if (!res.ok) {
      if (res.status === 401) {
        redirect('/login?reason=session');
      }
      if (process.env.NODE_ENV === 'development') {
        const text = await res.text().catch(() => '');
        console.error(`[apiMutate] ${options.method} ${path} → ${res.status}`, text);
      }
      return null;
    }

    invalidatePublicAcademicCatalog(path, options.method);
    // 204 No Content or empty body
    const text = await res.text();
    if (!text) return null;
    return JSON.parse(text) as T;
  } catch (err) {
    if (isNextRedirectError(err)) throw err;
    if (process.env.NODE_ENV === 'development') console.error(`[apiMutate] network error ${options.method} ${path}:`, err);
    return null;
  }
}

/**
 * Ekstrak pesan error API yang ramah dari body respons gagal.
 * NestJS exception → { message: string }. ZodPipe (validasi) → { message: [{field,message}] }.
 * Selalu kembalikan string yang bisa ditampilkan ke user.
 */
export function apiErrorMessage(body: unknown, fallback = 'Gagal memproses permintaan.'): string {
  if (body && typeof body === 'object' && 'message' in body) {
    const m = (body as { message: unknown }).message;
    if (typeof m === 'string' && m.trim()) return m;
    if (Array.isArray(m)) {
      const parts = m
        .map((x) => {
          if (typeof x === 'string') return x;
          if (x && typeof x === 'object' && 'message' in x) {
            const field = 'field' in x && (x as { field: unknown }).field ? `${(x as { field: unknown }).field}: ` : '';
            return `${field}${(x as { message: unknown }).message}`;
          }
          return '';
        })
        .filter(Boolean);
      if (parts.length) return parts.join('; ');
    }
  }
  return fallback;
}
