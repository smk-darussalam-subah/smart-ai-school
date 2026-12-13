'use client';
import { useEffect, useState } from 'react';
import { fetchClassRoster, fetchGradeRoster, type RosterStudent } from '../actions';

/** Invalidates old class/read responses. Failed reads never become an empty successful roster. */
export function useClassRoster(
  classId: string,
  enabled = true,
  period?: { assignmentId: string; academicYear: string; semester: number },
) {
  const { assignmentId, academicYear, semester } = period ?? {};
  const scope = [classId, assignmentId, academicYear, semester].join('/');
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{
    scope: string;
    attempt: number;
    status: 'loading' | 'ready' | 'error';
    data: RosterStudent[];
    error: string;
    historical?: boolean;
  }>({ scope, attempt, status: 'loading', data: [], error: '' });
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setRead({ scope, attempt, status: 'loading', data: [], error: '' });
    const request = assignmentId && academicYear && semester
      ? fetchGradeRoster(assignmentId, academicYear, semester)
      : fetchClassRoster(classId);
    request
      .then((result) => {
        if (!active) return;
        setRead(
          result.success
            ? { scope, attempt, status: 'ready', data: result.data, error: '',
              historical: 'historical' in result && result.historical === true }
            : { scope, attempt, status: 'error', data: [], error: result.error },
        );
      })
      .catch(() => {
        if (active)
          setRead({
            scope,
            attempt,
            status: 'error',
            data: [],
            error: 'Daftar siswa belum dapat dimuat. Coba lagi.',
          });
      });
    return () => {
      active = false;
    };
  }, [classId, assignmentId, academicYear, semester, scope, attempt, enabled]);
  const current = enabled && read.scope === scope && read.attempt === attempt;
  return {
    roster: current ? read.data : [],
    status: current ? read.status : 'loading',
    error: current ? read.error : '',
    historical: current && read.historical === true,
    retry: () => setAttempt((value) => value + 1),
  };
}
