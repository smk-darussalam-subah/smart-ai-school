import { getServerSession } from 'next-auth';
import { redirect } from 'next/navigation';
import { cookies } from 'next/headers';
import { isStaffTheme, STAFF_THEME_COOKIE } from '@/lib/staff-theme';
import { authOptions } from '@/lib/auth';
import AppShell from '@/components/layout/AppShell';
import { DashboardProviders } from '@/components/providers/DashboardProviders';
import { getActiveViewAs, getEffectiveRoles } from '@/lib/view-as';
import { apiFetch } from '@/lib/api';
import { HeartbeatProvider } from '@/components/HeartbeatProvider';
import { LoginEventRecorder } from '@/components/LoginEventRecorder';
import { CURRENT_CONSENT_VERSION } from '@/lib/constants';
import { BellPatternProvider } from '@/components/providers/BellPatternProvider';
import type { BellTimingCatalog } from '@/lib/bell-patterns';
import { AttendanceEngine } from '@/components/attendance/AttendanceEngine';
import TeachingFollowUpReminder from '@/components/attendance/TeachingFollowUpReminder';
import { isTerminalSessionError } from '@/lib/auth-session-state';
import { SessionRecoveryNotice } from '@/components/auth/SessionRecoveryNotice';

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const session = await getServerSession(authOptions);

  // Double-check auth (middleware already guards this, belt-and-suspenders)
  if (!session) redirect('/login');
  if (isTerminalSessionError(session.error)) redirect('/login?reason=session');
  if (!session.accessToken) {
    if (session.error === 'RefreshAccessTokenTemporaryError')
      return (
        <SessionRecoveryNotice message="Layanan akun sekolah sementara belum tersedia. Tunggu sekitar 30 detik, lalu coba lagi." />
      );
    redirect('/login?reason=session');
  }

  const viewAs = await getActiveViewAs(session);
  const roles = await getEffectiveRoles(session);

  // SISWA & ORANG_TUA dashboards are self-contained mobile-first apps with
  // native bottom navigation. Hide AppShell chrome (sidebar, mobile nav, top bar)
  // so only the workspace content is rendered.
  const hideChrome =
    (roles.includes('SISWA') || roles.includes('ORANG_TUA')) &&
    !roles.includes('GURU') &&
    !roles.includes('KEPALA_SEKOLAH');

  const preference = hideChrome ? undefined : (await cookies()).get(STAFF_THEME_COOKIE)?.value;

  // Ambil effective permissions dari backend
  const token = session.accessToken ?? '';
  const [meData, posData, bellCatalog] = await Promise.all([
    apiFetch<{ permissions: string[] }>('/auth/me', token),
    apiFetch<{
      academicYear: unknown;
      positions: { status: 'ACTIVE'; position: { code: string; name: string } }[];
    }>('/positions/my-positions', token),
    apiFetch<BellTimingCatalog>('/bell-schedules/catalog', token),
  ]);
  // R-24: Sidebar gets position codes only from active effective appointments.
  const positionRoles: string[] = (posData?.positions ?? []).map((p) => p.position.code);
  // meData === null berarti /auth/me GAGAL (401/5xx/network) — BUKAN "tanpa izin".
  // Tanpa pembedaan ini, sidebar runtuh ke menu kosong (hanya Beranda) saat fetch gagal.
  // permError = true → Sidebar masuk mode terbatas (filter role saja) alih-alih menyembunyikan semua.
  const permError = meData === null;
  if (permError)
    return (
      <SessionRecoveryNotice
        message="Informasi akses sekolah belum dapat dimuat. Coba lagi; tidak ada perubahan izin yang disimpulkan dari kegagalan ini."
        retryHref="/dashboard"
      />
    );
  const userPermissions: string[] = meData?.permissions ?? [];

  // ── PDP Consent check ─────────────────────────────────────────────────────
  // Checked from DB (via /auth/me) — NOT from JWT — so it's always fresh.
  // After user consents, the DB is updated, and the NEXT page load sees the
  // new consentVersion immediately (no JWT stale-data problem).
  const userConsentVersion = (meData as { consentVersion?: string | null } | null)?.consentVersion;
  if (!permError && (!userConsentVersion || userConsentVersion !== CURRENT_CONSENT_VERSION)) {
    redirect('/consent');
  }

  return (
    <DashboardProviders session={session}>
      <BellPatternProvider
        profiles={(bellCatalog?.profiles ?? []).map((profile) => ({
          ...profile,
          revokedAt: null,
          provenance: '',
        }))}
        periods={bellCatalog?.periods ?? []}
      >
        <AttendanceEngine
          enabled={
            !viewAs &&
            (userPermissions.includes('*') || userPermissions.includes('staff.attendance.checkin'))
          }
        >
          <HeartbeatProvider>
            {!viewAs && roles.includes('GURU') && session.keycloakId &&
              (userPermissions.includes('*') || userPermissions.includes('academic.class-session.read')) &&
              <TeachingFollowUpReminder viewer={session.keycloakId} />}
            <LoginEventRecorder />
            {/* Learner pages own their shell. Render the routed boundary directly
                so hydration can claim its streaming markers without an extra wrapper. */}
            {hideChrome ? children : (
              <AppShell
                viewAs={viewAs}
                permissions={userPermissions}
                permError={permError}
                positionRoles={positionRoles}
                initialTheme={isStaffTheme(preference) ? preference : 'system'}
              >
                {children}
              </AppShell>
            )}
          </HeartbeatProvider>
        </AttendanceEngine>
      </BellPatternProvider>
    </DashboardProviders>
  );
}
