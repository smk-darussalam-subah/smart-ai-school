// Business-contract tests already stub the auth boundary; writable-cookie
// behavior is exercised separately in action-session tests and real Next HTTP.
jest.mock('@/lib/action-session', () => ({
  getActionSession: (...args: unknown[]) => jest.requireMock('next-auth').getServerSession(...args),
}));
jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
jest.mock('../lib/auth', () => ({ authOptions: {} }));
jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('next/navigation', () => ({ redirect: jest.fn() }));
import { getServerSession } from 'next-auth';
import { revalidatePath } from 'next/cache';
import {
  completeAssessmentSession,
  createGrade,
  fetchAssessmentCompletionPreview,
  fetchAssessmentSession,
  gradeEssayResponse,
  reviewLateAssessmentSubmission,
} from '../app/dashboard/akademik/actions';

const fetchMock = jest.fn();
const originalFetch = global.fetch;
beforeEach(() => {
  jest.clearAllMocks();
  global.fetch = fetchMock;
  jest.mocked(getServerSession).mockResolvedValue({ accessToken: 'synthetic-local-token' });
});

describe('manual grade submission', () => {
  const grade = {
    studentId: '10000000-0000-4000-8000-000000000001',
    assignmentId: '10000000-0000-4000-8000-000000000002',
    semester: 1,
    score: 75,
    type: 'uh',
  };

  it('sends only fields accepted by POST /grades and refreshes the gradebook on success', async () => {
    const stalePayload = { ...grade, academicYear: '2026/2027', submittedBy: 'ignored' };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'grade-1' }), { status: 201 }));

    await expect(createGrade(stalePayload)).resolves.toMatchObject({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(/\/api\/v1\/grades$/);
    expect(fetchMock.mock.calls[0][1].method).toBe('POST');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(grade);
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/akademik');
  });

  it('preserves zero and a teacher note while surfacing a duplicate grade rejection', async () => {
    const gradeWithNote = { ...grade, score: 0, type: 'uas', notes: 'Catatan uji' };
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Nilai UAS sudah ada' }), { status: 409 }),
    );

    const stalePayload = { ...gradeWithNote, academicYear: '2026/2027' };
    await expect(createGrade(stalePayload)).resolves.toMatchObject({
      success: false,
      httpStatus: 409,
      error: 'Nilai UAS sudah ada',
    });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(gradeWithNote);
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
afterAll(() => {
  global.fetch = originalFetch;
});

describe('assessment mutation -> authoritative academic page invalidation', () => {
  const actions = [
    () => completeAssessmentSession('session-1'),
    () =>
      gradeEssayResponse('session-1', 'response-1', {
        questionId: 'question-1',
        criteriaScores: { reasoning: 90 },
      }),
    () =>
      reviewLateAssessmentSubmission('session-1', 'response-1', {
        decision: 'accept',
        note: 'Koneksi telah diperiksa',
      }),
  ];
  it.each(actions.map((action, index) => [index, action] as const))(
    'refreshes official reads after successful mutation %i',
    async (_index, action) => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'session-1', gradingSummary: { gradedCount: 1 } }), {
          status: 200,
        }),
      );
      expect((await action()).success).toBe(true);
      expect(revalidatePath).toHaveBeenCalledTimes(1);
      expect(revalidatePath).toHaveBeenCalledWith('/dashboard/akademik');
      expect(fetchMock.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ method: 'PATCH', cache: 'no-store' }),
      );
    },
  );
  it.each(actions.map((action, index) => [index, action] as const))(
    'keeps a failed mutation %i distinct from a fresh successful read',
    async (_index, action) => {
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: 'Periode ditutup' }), { status: 409 }),
      );
      expect((await action()).success).toBe(false);
      expect(revalidatePath).not.toHaveBeenCalled();
    },
  );
});

describe('readback after a lost completion response', () => {
  it('refreshes the recap after verifying a closed session by ID', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'session-1', status: 'completed' })));
    await expect(fetchAssessmentSession('session-1', true)).resolves.toMatchObject({ success: true });
    expect(fetchMock.mock.calls[0][1].method).toBe('GET');
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/akademik');
  });

  it.each([
    ['unchanged', 0, true],
    ['unchanged', null, false],
    ['new', null, false],
  ] as const)('refreshes only for a confirmed saved recovery row (%s, %s)', async (kind, current, refresh) => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ gradebook: { rows: [{ kind, current }] } })));
    await expect(fetchAssessmentCompletionPreview('session-1', true)).resolves.toMatchObject({ success: true });
    expect(fetchMock.mock.calls[0][1].method).toBe('GET');
    expect(revalidatePath).toHaveBeenCalledTimes(refresh ? 1 : 0);
  });

  it('refreshes on a fresh recovery read after an earlier read preceded the commit', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ gradebook: { rows: [{ kind: 'new', current: null }] } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ gradebook: { rows: [{ kind: 'unchanged', current: 84 }] } })));
    await fetchAssessmentCompletionPreview('session-1', true);
    expect(revalidatePath).not.toHaveBeenCalled();

    await fetchAssessmentCompletionPreview('session-1', true);
    expect(revalidatePath).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map(([, init]) => init.method)).toEqual(['GET', 'GET']);
  });

  it('does not refresh on a denied recovery read', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ message: 'Akses ditolak' }), { status: 403 }));
    await expect(fetchAssessmentCompletionPreview('session-1', true)).resolves.toMatchObject({ success: false, httpStatus: 403 });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
