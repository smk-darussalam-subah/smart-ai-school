import type { Job } from 'bullmq';
import * as webpush from 'web-push';
import type { NotificationAdapter } from '@smk/types';
import { resolveNotificationIntent } from '../common/helpers/class-session-notification';
import { createNotificationWorker } from '../notification/notification-worker';
import type { NotifJob } from '../notification/queue.config';
import type { PrismaService } from '../prisma/prisma.service';
import { PushService } from '../push/push.service';
import type { VerifyPushDeliveryDto } from '../push/dto/push.dto';

jest.mock('bullmq', () => ({
  Worker: jest.fn((_name, run) => ({ run, on: jest.fn() })),
}));
jest.mock('web-push', () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }));
jest.mock('@smk/logger', () => ({
  logger: { info: jest.fn(), debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));
jest.mock('../common/helpers/class-session-notification', () => ({
  resolveNotificationIntent: jest.fn(),
}));
jest.mock('../common/helpers/role-helpers', () => ({
  resolveUserId: jest.fn(async () => 'recipient-1'),
}));

const logId = '16f62248-1365-4a79-8831-0a7115f634bc';
const userId = 'recipient-1';
const providerSend = jest.mocked(webpush.sendNotification);
type Outcome = number | 'transport' | 'invalid';
type Status = 'pending' | 'sent' | 'failed';

function fixture(outcomes: Outcome[], prior?: NotifJob['pushProgress']) {
  const row = {
    id: logId, recipient: userId, channel: 'push' as const, subject: 'Konfirmasi sesi',
    body: 'Sesi sintetis', refType: 'class_session_alert', refId: logId,
    status: 'pending' as Status, sentAt: null as Date | null, error: null as string | null, createdAt: new Date(),
  };
  const subscriptions = new Map(outcomes.map((outcome, index) => {
    const id = 'device-' + index;
    return [id, {
      id, outcome, endpoint: 'https://fcm.googleapis.com/fcm/send/' + id,
      keys: outcome === 'invalid' ? {} : { p256dh: 'fixture-p', auth: 'fixture-a' },
    }];
  }));
  const providerCalls: string[] = [];
  const acceptedPayloads = new Map<string, VerifyPushDeliveryDto>();
  const deleted: string[] = [];
  let intentCurrent = true;
  let receiptFailure = false;
  let storedJob: NotifJob = {
    logId, channel: 'push', to: userId, body: row.body,
    ...(prior ? { pushProgress: prior } : {}),
  };

  const db = {
    notificationLog: {
      findFirst: jest.fn(async ({ where }) => {
        const status = typeof where.status === 'string' ? where.status === row.status
          : where.status.in.includes(row.status);
        return status && where.recipient === row.recipient ? { ...row } : null;
      }),
      updateMany: jest.fn(async ({ where, data }) => {
        if (where.status !== row.status) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    pushSubscription: {
      findMany: jest.fn(async () => [...subscriptions.values()]),
      findFirst: jest.fn(async ({ where }) => {
        const sub = [...subscriptions.values()].find(item => item.endpoint === where.endpoint);
        return sub && where.userId === userId ? { id: sub.id } : null;
      }),
      delete: jest.fn(async ({ where }) => {
        deleted.push(where.id);
        subscriptions.delete(where.id);
      }),
    },
  };
  jest.mocked(resolveNotificationIntent).mockImplementation(async () => {
    if (row.status !== 'pending') return null;
    if (!intentCurrent) {
      row.status = 'failed';
      row.error = 'STALE_INTENT';
      return null;
    }
    return row as Awaited<ReturnType<typeof resolveNotificationIntent>>;
  });

  providerSend.mockImplementation(async (subscription, payload) => {
    const device = [...subscriptions.values()].find(item => item.endpoint === subscription.endpoint)!;
    providerCalls.push(device.id);
    if (device.outcome === 201) {
      const { delivery, deliveryProof, ...display } = JSON.parse(String(payload));
      acceptedPayloads.set(device.id, {
        endpoint: subscription.endpoint, proof: deliveryProof, message: { ...delivery, ...display },
      });
      return { statusCode: 201, body: '', headers: {} } as Awaited<ReturnType<typeof webpush.sendNotification>>;
    }
    if (device.outcome === 'transport') throw new Error('synthetic transport error');
    throw Object.assign(new Error('synthetic provider rejection'), { statusCode: device.outcome });
  });

  const prisma = db as unknown as PrismaService;
  const makeProcessor = () => {
    const pushService = new PushService(prisma);
    const worker = createNotificationWorker({}, {} as NotificationAdapter, prisma, 'test', pushService);
    return { pushService, run: (worker as unknown as { run: (job: Job<NotifJob>) => Promise<void> }).run };
  };
  return {
    row, subscriptions, deleted, providerCalls, acceptedPayloads,
    get receipts() { return storedJob.pushProgress?.acceptedSubscriptionIds ?? []; },
    failReceipt: () => { receiptFailure = true; },
    revoke: () => { intentCurrent = false; },
    verify: async (device: string) => {
      const { pushService } = makeProcessor();
      return (await pushService.verifyDelivery(acceptedPayloads.get(device)!,
        { keycloakId: 'synthetic' } as Parameters<PushService['verifyDelivery']>[1])).deliver;
    },
    run: async (attemptsMade = 0) => {
      // Recreate processor and job object from persisted data on every retry.
      const { run } = makeProcessor();
      const data = structuredClone(storedJob);
      await run({
        data, attemptsMade, opts: { attempts: 2 },
        updateData: async (next: NotifJob) => {
          if (receiptFailure) throw new Error('synthetic Redis write failure');
          storedJob = structuredClone(next);
        },
      } as Job<NotifJob>);
    },
  };
}

describe('Web Push notification delivery outcomes and retries', () => {
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  beforeEach(() => {
    process.env.VAPID_PUBLIC_KEY = 'synthetic-public';
    process.env.VAPID_PRIVATE_KEY = 'synthetic-private';
    jest.clearAllMocks();
  });
  afterAll(() => {
    if (publicKey === undefined) delete process.env.VAPID_PUBLIC_KEY;
    else process.env.VAPID_PUBLIC_KEY = publicKey;
    if (privateKey === undefined) delete process.env.VAPID_PRIVATE_KEY;
    else process.env.VAPID_PRIVATE_KEY = privateKey;
  });

  it.each([{ outcomes: [] }, { outcomes: [404, 410] }, { outcomes: ['invalid'] }] as { outcomes: Outcome[] }[])(
    'records failed without sentAt when no provider accepts (%j)',
    async ({ outcomes }) => {
      const f = fixture(outcomes);
      await f.run();
      expect(f.row).toMatchObject({
        status: 'failed', sentAt: null, error: 'PUSH_NO_PROVIDER_ACCEPTANCE',
      });
      expect(f.subscriptions.size).toBe(0);
    },
  );

  it('records one acceptance and keeps only valid subscriptions', async () => {
    const f = fixture([404, 201, 410]);
    await f.run();
    expect(f.row).toMatchObject({ status: 'sent', sentAt: expect.any(Date), error: null });
    expect(f.deleted).toEqual(['device-0', 'device-2']);
    expect(f.receipts).toEqual(['device-1']);
    expect(await f.verify('device-1')).toBe(true);
  });

  it('persists per-device acceptance and skips acknowledged devices after retry', async () => {
    const f = fixture([201, 503, 201]);
    await expect(f.run()).rejects.toThrow('PUSH_DELIVERY_FAILED');
    expect(f.row.status).toBe('pending');
    expect(f.receipts).toEqual(['device-0', 'device-2']);
    expect(await f.verify('device-0')).toBe(true);
    f.subscriptions.get('device-1')!.outcome = 201;
    await f.run(1);
    expect(f.providerCalls).toEqual(['device-0', 'device-1', 'device-2', 'device-1']);
    expect(f.row.status).toBe('sent');
    expect(await f.verify('device-0')).toBe(true);
    expect(await f.verify('device-1')).toBe(true);
  });

  it('retains verified acceptance after retry exhaustion', async () => {
    const f = fixture([201, 503, 201]);
    await expect(f.run()).rejects.toThrow('PUSH_DELIVERY_FAILED');
    await f.run(1);
    expect(f.providerCalls).toEqual(['device-0', 'device-1', 'device-2', 'device-1']);
    expect(f.row).toMatchObject({ status: 'sent', error: 'PUSH_PARTIAL_DELIVERY' });
    expect(await f.verify('device-0')).toBe(true);
    expect(f.subscriptions.size).toBe(3);
  });

  it.each([401, 403, 429, 503, 'transport'] as Outcome[])(
    'keeps valid subscriptions after provider failure %s and never records false sent',
    async (outcome) => {
      const f = fixture([outcome]);
      await expect(f.run()).rejects.toThrow('PUSH_DELIVERY_FAILED');
      expect(f.row.status).toBe('pending');
      await expect(f.run(1)).rejects.toThrow('PUSH_DELIVERY_FAILED');
      expect(f.row).toMatchObject({ status: 'failed', sentAt: null });
      expect(f.subscriptions.size).toBe(1);
    },
  );

  it('preserves confirmed acceptance on ambiguous queue receipt write failure', async () => {
    const f = fixture([201, 201]);
    f.failReceipt();
    await f.run();
    await f.run(1);
    expect(f.providerCalls).toEqual(['device-0']);
    expect(f.row).toMatchObject({ status: 'sent', error: 'PUSH_PARTIAL_DELIVERY' });
    expect(await f.verify('device-0')).toBe(true);
  });

  it('does not trust receipts for a different authoritative recipient', async () => {
    const f = fixture([201], { recipient: 'old-recipient', acceptedSubscriptionIds: ['device-0'] });
    await f.run();
    expect(f.providerCalls).toEqual(['device-0']);
    expect(f.row.status).toBe('sent');
  });

  it('does not retry or resurrect a revoked intent with a previously accepted endpoint', async () => {
    const f = fixture([201, 503]);
    await expect(f.run()).rejects.toThrow('PUSH_DELIVERY_FAILED');
    f.revoke();
    await f.run(1);
    expect(f.providerCalls).toEqual(['device-0', 'device-1']);
    expect(f.row).toMatchObject({ status: 'failed', error: 'STALE_INTENT' });
    expect(await f.verify('device-0')).toBe(false);
  });
});
