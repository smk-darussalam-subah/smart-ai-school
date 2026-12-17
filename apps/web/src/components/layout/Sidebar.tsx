'use client';

import * as React from 'react';
import { useSession } from 'next-auth/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import clsx from 'clsx';
import ViewAsSwitcher from './ViewAsSwitcher';
import {
  CLASS_CONFIG_DISCOVERABILITY_RULE,
  isNavigationItemVisible,
  PPDB_DISCOVERABILITY_RULE,
} from '@/lib/navigation-authority';
import { visiblePositionRoles } from '@/lib/sidebar-position-roles';
import { identityRoleLabel, isShellRouteActive, positionRoleLabel } from '@/lib/display-shell';
import LogoutButton from '@/components/shared/LogoutButton';
import {
  Home,
  BarChart3,
  BookOpen,
  BookMarked,
  CalendarDays,
  CalendarRange,
  ClipboardCheck,
  GraduationCap,
  Backpack,
  FileText,
  Users,
  ClipboardList,
  Wallet,
  Briefcase,
  MapPin,
  School,
  Megaphone,
  Sparkles,
  Brain,
  UserCog,
  Activity,
  ShieldCheck,
  LogOut,
  MessageSquare,
  Building2,
  FileCheck,
  LogIn,
  UserCheck,
  MonitorCog,
  CircleHelp,
  type LucideIcon,
} from 'lucide-react';

// =============================================================================
// Role → Label mapping
// =============================================================================
const ROLE_COLORS: Record<string, string> = {
  SUPER_ADMIN: 'bg-red-100 text-red-700',
  TATA_USAHA: 'bg-teal-100 text-teal-700',
  GURU: 'bg-blue-100 text-blue-700',
  SISWA: 'bg-green-100 text-green-700',
  ORANG_TUA: 'bg-yellow-100 text-yellow-700',
  INDUSTRI: 'bg-orange-100 text-orange-700',
};

// =============================================================================
// Navigasi — dikelompokkan (2L). Role & permission DIPERTAHANKAN persis dari
// versi lama (tidak mengubah otorisasi). Item tanpa visible → group ikut hilang.
// =============================================================================
interface NavItem {
  label: string;
  href: string;
  icon: LucideIcon;
  roles?: string[];
  permissions?: string[];
}
interface NavGroup {
  title: string;
  items: NavItem[];
}

const NAV_GROUPS: NavGroup[] = [
  {
    title: 'Ringkasan',
    items: [
      { label: 'Beranda', href: '/dashboard', icon: Home },
      {
        label: 'Tindak Lanjut',
        href: '/dashboard/tindak-lanjut',
        icon: ClipboardList,
        roles: ['GURU', 'WAKA_KURIKULUM', 'KEPALA_SEKOLAH'],
        permissions: ['academic.class-session.read', 'report.review', 'report.publish'],
      },
      {
        label: 'Dasbor Eksekutif',
        href: '/dashboard/executive',
        icon: BarChart3,
        roles: ['KEPALA_SEKOLAH', 'SUPER_ADMIN'],
        permissions: ['finance.read'],
      },
      {
        label: 'Monitoring Operasional',
        href: '/dashboard/monitoring',
        icon: MonitorCog,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA'],
      },
    ],
  },
  {
    title: 'Akademik',
    items: [
      {
        label: 'Akademik',
        href: '/dashboard/akademik',
        icon: BookOpen,
        roles: [
          'GURU',
          'SISWA',
          'KEPALA_SEKOLAH',
          'SUPER_ADMIN',
          'TATA_USAHA',
          'ORANG_TUA',
          'WAKA_KURIKULUM',
          'KAPROG',
        ],
        permissions: ['academic.grade.read', 'academic.teaching.read'],
      },
      {
        label: 'Ujian',
        href: '/dashboard/ujian',
        icon: CalendarDays,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'GURU', 'TATA_USAHA', 'SISWA'],
      },
      {
        label: 'Jadwal',
        href: '/dashboard/jadwal',
        icon: CalendarDays,
        roles: [
          'SUPER_ADMIN',
          'KEPALA_SEKOLAH',
          'TATA_USAHA',
          'GURU',
          'SISWA',
          'ORANG_TUA',
          'WAKA_KURIKULUM',
          'KAPROG',
        ],
        permissions: ['academic.schedule.read'],
      },
      {
        label: 'Nilai & Absensi',
        href: '/dashboard/nilai',
        icon: ClipboardCheck,
        roles: ['SISWA', 'ORANG_TUA'],
        permissions: ['grade.own.read', 'grade.child.read'],
      },
      {
        label: 'Rapor',
        href: '/dashboard/rapor',
        icon: GraduationCap,
        roles: [
          'SISWA',
          'ORANG_TUA',
          'KEPALA_SEKOLAH',
          'SUPER_ADMIN',
          'TATA_USAHA',
          'GURU',
          'WAKA_KURIKULUM',
          'KAPROG',
        ],
        permissions: ['report.read'],
      },
      {
        label: 'Penutupan Semester',
        href: '/dashboard/penutupan-semester',
        icon: ShieldCheck,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'WAKA_KURIKULUM', 'KAPROG'],
        permissions: ['academic.final-report.read', 'academic.semester.close'],
      },
      {
        label: 'Kegiatan Kelas',
        href: '/dashboard/kegiatan',
        icon: Backpack,
        roles: [
          'GURU',
          'SISWA',
          'ORANG_TUA',
          'KEPALA_SEKOLAH',
          'SUPER_ADMIN',
          'TATA_USAHA',
          'WAKA_KESISWAAN',
          'KAPROG',
        ],
        permissions: ['activity.read'],
      },
      {
        label: 'Review Modul Ajar',
        href: '/dashboard/rpp',
        icon: FileText,
        roles: ['KEPALA_SEKOLAH', 'SUPER_ADMIN', 'WAKA_KURIKULUM', 'KAPROG'],
        permissions: ['rpp.read'],
      },
    ],
  },
  {
    title: 'Kesiswaan',
    items: [
      {
        label: 'Data Siswa',
        href: '/dashboard/siswa',
        icon: Users,
        roles: [
          'GURU',
          'KEPALA_SEKOLAH',
          'SUPER_ADMIN',
          'TATA_USAHA',
          'KEPALA_TU',
          'WAKA_KESISWAAN',
          'KAPROG',
          'GURU_BK',
          'OPERATOR_DAPODIK',
        ],
        permissions: ['student.read'],
      },
      { label: 'PPDB', href: '/dashboard/ppdb', icon: ClipboardList, ...PPDB_DISCOVERABILITY_RULE },
      {
        label: 'Lowongan',
        href: '/dashboard/lowongan',
        icon: Briefcase,
        roles: ['INDUSTRI', 'SISWA'],
        permissions: ['student.read', 'ai.chat'],
      },
    ],
  },
  {
    title: 'Keuangan',
    items: [
      {
        label: 'Keuangan',
        href: '/dashboard/keuangan',
        icon: Wallet,
        roles: [
          'KEPALA_SEKOLAH',
          'SUPER_ADMIN',
          'TATA_USAHA',
          'SISWA',
          'ORANG_TUA',
          'KEPALA_TU',
          'BENDAHARA',
        ],
        permissions: ['finance.read', 'finance.own.read', 'finance.child.read'],
      },
    ],
  },
  {
    title: 'Guru',
    items: [
      {
        label: 'Presensi Guru',
        href: '/dashboard/presensi-guru',
        icon: MapPin,
        roles: ['GURU', 'SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA'],
        permissions: ['teacher.attendance.read'],
      },
    ],
  },
  {
    title: 'Komunikasi',
    items: [
      {
        label: 'Pengumuman',
        href: '/dashboard/pengumuman',
        icon: Megaphone,
        roles: [
          'WAKA_KESISWAAN',
          'WAKA_HUMAS',
          'WAKA_SARPRAS',
          'KOOR_BKK',
          'KOOR_HUBIN',
          'INDUSTRI',
        ],
        permissions: ['announcement.read'],
      },
      {
        label: 'Editorial Beranda',
        href: '/dashboard/editorial-beranda',
        icon: MessageSquare,
        roles: ['WAKA_HUMAS'],
        permissions: ['school.testimonial.moderate'],
      },
      { label: 'Asisten AI', href: '/dashboard/ai', icon: Sparkles, permissions: ['ai.chat'] },
      {
        label: 'Basis Pengetahuan',
        href: '/dashboard/knowledge',
        icon: Brain,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA'],
        permissions: ['ai.knowledge.read'],
      },
    ],
  },
  {
    title: 'Administrasi Sistem',
    items: [
      {
        label: 'Manajemen Pengguna',
        href: '/dashboard/users',
        icon: UserCog,
        roles: ['SUPER_ADMIN', 'TATA_USAHA', 'KEPALA_TU', 'STAF_KEPEGAWAIAN'],
        permissions: ['user.read'],
      },
      {
        label: 'Struktur Organisasi',
        href: '/dashboard/struktur-organisasi',
        icon: Briefcase,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH'],
      },
      {
        label: 'Mata Pelajaran',
        href: '/dashboard/mapel',
        icon: BookMarked,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'GURU'],
      },
      {
        label: 'Manajemen Kelas',
        href: '/dashboard/kelas',
        icon: School,
        ...CLASS_CONFIG_DISCOVERABILITY_RULE,
      },
      {
        label: 'Kalender & Agenda',
        href: '/dashboard/kalender',
        icon: CalendarDays,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA', 'WAKA_HUMAS'],
        permissions: ['school.calendar.manage'],
      },
      {
        label: 'Tahun Ajaran',
        href: '/dashboard/tahun-ajaran',
        icon: CalendarRange,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH'],
      },
      {
        label: 'Kesehatan Sistem',
        href: '/dashboard/health',
        icon: Activity,
        roles: ['SUPER_ADMIN'],
        permissions: ['audit.read'],
      },
      {
        label: 'Log Notifikasi WA',
        href: '/dashboard/wa-log',
        icon: MessageSquare,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH'],
      },
      {
        label: 'Profil Sekolah',
        href: '/dashboard/profil',
        icon: Building2,
        roles: ['SUPER_ADMIN'],
      },
      {
        label: 'Audit Log',
        href: '/dashboard/audit',
        icon: ShieldCheck,
        roles: ['SUPER_ADMIN'],
        permissions: ['audit.read'],
      },
      {
        label: 'Status PDP',
        href: '/dashboard/audit/consent',
        icon: FileCheck,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH'],
      },
      {
        label: 'Login Events',
        href: '/dashboard/audit/login-events',
        icon: LogIn,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH'],
      },
      {
        label: 'User Online',
        href: '/dashboard/audit/online-users',
        icon: UserCheck,
        roles: ['SUPER_ADMIN', 'KEPALA_SEKOLAH', 'TATA_USAHA'],
      },
    ],
  },
];

// =============================================================================
// Sidebar Component
// =============================================================================
export function Sidebar({
  viewAs = null,
  permissions = [],
  permError = false,
  positionRoles = [],
  className,
  onNavigate,
}: {
  viewAs?: string | null;
  permissions?: string[];
  permError?: boolean;
  positionRoles?: string[];
  className?: string;
  onNavigate?: () => void;
}) {
  const { data: session } = useSession();
  const pathname = usePathname();
  const realRoles: string[] = (session?.roles as string[]) ?? [];
  // Mode tinjau: sempitkan tampilan ke role terpilih (server sudah validasi cookie)
  const roles: string[] = viewAs && realRoles.includes(viewAs) ? [viewAs] : realRoles;
  // R-24: Gabungkan session roles + position codes dari backend untuk sidebar filtering
  const effectiveRoles: string[] = viewAs ? roles : [...new Set([...roles, ...positionRoles])];

  const primaryRole = roles[0] ?? '';
  const roleLabel = identityRoleLabel(primaryRole);
  const roleBadgeColor = ROLE_COLORS[primaryRole] ?? 'bg-gray-100 text-gray-700';

  // R-24: Tampilkan badge jabatan tambahan jika ada position roles di luar session
  const extraPositionRoles = visiblePositionRoles(viewAs, roles, positionRoles);

  // Kontrak izin: SUPER_ADMIN = wildcard '*' hanya setelah projection /auth/me berhasil.
  // Saat projection gagal, item berpermission disembunyikan agar shell dan route sama-sama fail closed.
  const isSuperAdmin = effectiveRoles.includes('SUPER_ADMIN');
  const effectivePermissions = isSuperAdmin && !permError ? ['*'] : permissions;

  const isVisible = (item: NavItem): boolean =>
    isNavigationItemVisible(item, effectiveRoles, effectivePermissions, permError);

  const visibleGroups = NAV_GROUPS.map((g) => ({ ...g, items: g.items.filter(isVisible) })).filter(
    (g) => g.items.length > 0,
  );

  const isItemActive = (href: string) => isShellRouteActive(pathname, href);

  return (
    <aside
      className={clsx(
        'flex min-h-screen w-64 flex-col overflow-hidden border-r border-emerald-900/10 bg-white shadow-soft-sm dark:bg-slate-900',
        className,
      )}
    >
      {/* Brand */}
      <div className="flex items-center gap-3 px-5 h-16 border-b border-gray-100">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-smk-emerald-deep">
          <span className="text-white text-sm font-bold">D</span>
        </div>
        <div className="min-w-0">
          <p className="font-bold text-gray-900 text-sm leading-tight">DIIS</p>
          <p className="text-xs text-gray-400 truncate">SMK Darussalam Subah</p>
        </div>
      </div>

      {/* Info pengguna */}
      <div className="px-5 py-4 border-b border-gray-100">
        <p className="text-sm font-medium text-gray-800 truncate">{session?.user?.name ?? '—'}</p>
        <p className="text-xs text-gray-400 truncate mb-2">{session?.user?.email ?? ''}</p>
        <span className={clsx('badge', roleBadgeColor)}>
          Identitas: {roleLabel}
          {viewAs ? ' · tinjau' : ''}
        </span>
        {/* Appointment aktif berasal dari resolver server, bukan identity role Keycloak. */}
        {extraPositionRoles.length > 0 && (
          <div className="mt-2 space-y-1" aria-label="Appointment aktif">
            <p className="text-[10px] font-semibold uppercase text-slate-400">Appointment aktif</p>
            {extraPositionRoles.map((code) => (
              <p
                key={code}
                className="rounded-md border border-blue-100 bg-blue-50 px-2 py-1 text-[11px] font-medium text-blue-800"
              >
                {positionRoleLabel(code)}
              </p>
            ))}
          </div>
        )}
        <div className="mt-3">
          <ViewAsSwitcher realRoles={realRoles} viewAs={viewAs} />
        </div>
      </div>

      {/* Navigasi (grup) */}
      <nav className="flex-1 px-3 py-4 space-y-4 overflow-y-auto">
        {permError && (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] leading-snug text-amber-700">
            Gagal memuat izin. Menu tampil <span className="font-semibold">mode terbatas</span> —
            coba muat ulang halaman.
          </div>
        )}
        {visibleGroups.map((group) => (
          <div key={group.title}>
            <p className="px-3 mb-1 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">
              {group.title}
            </p>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = isItemActive(item.href);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? 'page' : undefined}
                    className={clsx(
                      'relative flex min-h-11 items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700 focus-visible:ring-offset-1',
                      item.href === '/dashboard/tindak-lanjut'
                        ? 'border border-orange-200 bg-orange-50 text-orange-900 hover:bg-orange-100 dark:border-orange-800 dark:bg-orange-950 dark:text-orange-200 dark:hover:bg-orange-900'
                        : active
                        ? 'bg-emerald-50 text-emerald-800'
                        : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
                    )}
                  >
                    {active && (
                      <span className={clsx('absolute left-0 top-1.5 bottom-1.5 w-1 rounded-full',
                        item.href === '/dashboard/tindak-lanjut' ? 'bg-orange-600' : 'bg-smk-emerald')} />
                    )}
                    <Icon className="w-[18px] h-[18px] shrink-0" />
                    {item.label}
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Keluar */}
      <div className="px-3 py-4 border-t border-gray-100">
        <Link
          href="/dashboard/panduan"
          onClick={onNavigate}
          aria-current={isItemActive('/dashboard/panduan') ? 'page' : undefined}
          className={clsx(
            'mb-1 flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-700',
            isItemActive('/dashboard/panduan')
              ? 'bg-emerald-50 text-emerald-800'
              : 'text-gray-600 hover:bg-gray-50 hover:text-gray-900',
          )}
        >
          <CircleHelp className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
          Panduan
        </Link>
        <LogoutButton className="flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-gray-600 transition-colors hover:bg-red-50 hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700">
          <LogOut className="w-[18px] h-[18px] shrink-0" aria-hidden="true" />
          Keluar
        </LogoutButton>
      </div>
    </aside>
  );
}
