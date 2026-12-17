import { getServerSession } from 'next-auth';
import { NextResponse } from 'next/server';
import { authOptions } from '@/lib/auth';
import { resolveDashboardAuthority } from '@/lib/dashboard-authority';
import { getActiveViewAs } from '@/lib/view-as';
import { readDailyTeachingFollowUp, readFollowUpPeriod } from '@/lib/follow-up-server';

const headers = { 'Cache-Control': 'private, no-store' };

export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session?.accessToken) return NextResponse.json(null, { status: 401, headers });
  if (await getActiveViewAs(session)) return NextResponse.json(null, { status: 403, headers });
  const authority = await resolveDashboardAuthority(session);
  if (!authority.permissionCheckAvailable) return NextResponse.json(null, { status: 503, headers });
  if (!authority.hasRole('GURU') || !authority.can('academic.class-session.read'))
    return NextResponse.json(null, { status: 403, headers });
  const period = await readFollowUpPeriod(session.accessToken);
  if (!period) return NextResponse.json(null, { status: 503, headers });
  const result = await readDailyTeachingFollowUp(session.accessToken, authority, period);
  return NextResponse.json(result, { headers });
}
