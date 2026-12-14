import type * as NodeFs from 'node:fs';
import type * as NodeOs from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapacitySnapshot, CollectionScope } from '@seamnex/domain';
import { fakeDb } from '../../../support/fakes';
import type { AppConfig } from '../../../../src/config/config';
import {
  PostgresCapacityService,
  availableMemoryMb,
  measureDisk,
} from '../../../../src/modules/m19-capacity/capacity.service';

/**
 * Admission is the one place where "we did not measure" must never read as "there is room". The
 * tests therefore follow the fallback chain explicitly: a persisted snapshot, then a live probe of
 * the machine, then `source: 'unknown'` with `admissible: false`. The arithmetic itself comes from
 * `@seamnex/domain` and is exercised there; what is asserted here is the wiring, the rounding at the
 * contract boundary, and the ledger that is read instead of summed twice.
 */
const MIB = 1024 * 1024;

const h = vi.hoisted(() => ({
  withTransaction: vi.fn(),
  statfsSync: vi.fn(),
  statSync: vi.fn(),
  readFileSync: vi.fn(),
  cpus: vi.fn(),
  totalmem: vi.fn(),
  freemem: vi.fn(),
}));

vi.mock('@seamnex/db', () => ({ withTransaction: h.withTransaction }));
vi.mock('node:fs', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeFs>()),
  statfsSync: h.statfsSync,
  statSync: h.statSync,
  readFileSync: h.readFileSync,
}));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeOs>()),
  cpus: h.cpus,
  totalmem: h.totalmem,
  freemem: h.freemem,
}));

const SNAPSHOT = {
  host: { cpuCores: 8, memoryMb: 16_384, diskMb: 100_000 },
  allocated: { cpuCores: 2, memoryMb: 4_096, diskMb: 20_000 },
  platformReserve: { cpuCores: 1, memoryMb: 2_048, diskMb: 10_240 },
  oversubscriptionFactor: 1.25,
  diskPath: '/var/lib/seamnex',
  diskAvailableMb: 50_000,
  memoryAvailableMb: 8_000,
  instanceUsage: [],
  verdict: {
    admissible: true,
    headline: 'Room for more',
    detail: 'detail',
    shortfall: { cpuMilli: 0, memoryMb: 0, diskMb: 0 },
    reserveNote: 'reserve',
  },
  forecast: [],
};

function setup(routes: Parameters<typeof fakeDb>[0] = [], config: Record<string, unknown> = {}) {
  const db = fakeDb(routes);
  h.withTransaction.mockImplementation(async (_pool: unknown, fn: (tx: unknown) => unknown) =>
    fn(db.client),
  );
  const service = new PostgresCapacityService(db.pool, {
    SEAMNEX_INSTANCE_DATA_DIR: '/var/lib/seamnex',
    // FR-4.5: a sample is fresh for two sampling intervals.
    SEAMNEX_CAPACITY_SAMPLE_INTERVAL_MS: 60_000,
    ...config,
  } as unknown as AppConfig);
  return { db, service };
}

const SNAPSHOT_SELECT = 'FROM capacity_snapshot ORDER BY ts DESC LIMIT 1';
const LEDGER = 'WITH declared';
/** The ADR-BE-44 visibility query — the one statement that turns a scope into instance ids. */
const VISIBILITY = 'JOIN catalog_entry c ON c.key = i.entry_key';

const SCOPED: CollectionScope = {
  kind: 'scoped',
  domains: ['CRM & Sales Pipeline'],
  instanceIds: ['4c3f0a66-0000-4000-8000-000000000001'],
};

function usage(instanceId: string): CapacitySnapshot['instanceUsage'][number] {
  return {
    instanceId,
    entryKey: 'D01-01',
    product: 'EspoCRM',
    slug: instanceId,
    state: 'ready',
    cpuCores: 2,
    memoryMb: 4_096,
    diskMb: 20_480,
    diskQuotaMb: 20_480,
    measuredAt: null,
  };
}

function persisted(instanceUsage: CapacitySnapshot['instanceUsage']) {
  return [
    {
      ts: new Date('2026-03-04T05:06:07.000Z'),
      per_instance: { ...SNAPSHOT, instanceUsage },
    },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  h.cpus.mockReturnValue(new Array(8).fill({ model: 'test' }));
  h.totalmem.mockReturnValue(16 * 1024 * MIB);
  h.freemem.mockReturnValue(4 * 1024 * MIB);
  h.statfsSync.mockReturnValue({ bsize: 4_096, blocks: 25_000_000, bavail: 12_500_000 });
  // The test paths do not exist on disk, so the device comparison cannot resolve them.
  h.statSync.mockImplementation(() => {
    throw new Error('ENOENT');
  });
  h.readFileSync.mockImplementation(() => {
    throw new Error('not linux');
  });
});

describe('snapshot', () => {
  it('returns the newest persisted snapshot with its timestamp', async () => {
    const { service } = setup([
      [SNAPSHOT_SELECT, [{ ts: new Date('2026-03-04T05:06:07.000Z'), per_instance: SNAPSHOT }]],
    ]);

    await expect(service.snapshot()).resolves.toMatchObject({
      ts: '2026-03-04T05:06:07.000Z',
      host: SNAPSHOT.host,
    });
  });

  it('confines the per-instance table to a scoped caller and keeps the host figures', async () => {
    const { db, service } = setup([
      [SNAPSHOT_SELECT, persisted([usage('inst-1'), usage('inst-2')])],
      [VISIBILITY, [{ id: 'inst-2' }]],
    ]);

    const snapshot = await service.snapshot(SCOPED);

    // ADR-BE-44: only the table is filtered; the totals and the verdict still describe the machine.
    expect(snapshot.instanceUsage.map((row) => row.instanceId)).toEqual(['inst-2']);
    expect(snapshot.host).toEqual(SNAPSHOT.host);
    expect(snapshot.verdict).toEqual(SNAPSHOT.verdict);

    const visibility = db.calls.find((call) => call.sql.includes(VISIBILITY));
    // Both halves of the grant are bound: domain membership and individually granted instances.
    expect(visibility?.params).toEqual([SCOPED.domains, SCOPED.instanceIds]);
  });

  it('does not filter the table for a platform-wide scope', async () => {
    const { db, service } = setup([
      [SNAPSHOT_SELECT, persisted([usage('inst-1'), usage('inst-2')])],
    ]);

    const snapshot = await service.snapshot({ kind: 'platform' });

    expect(snapshot.instanceUsage).toHaveLength(2);
    // "Unrestricted" is expressed by not asking, never by a query that binds an empty scope.
    expect(db.calls.some((call) => call.sql.includes(VISIBILITY))).toBe(false);
  });

  it('measures and records one when nothing has been recorded yet', async () => {
    const { db, service } = setup([
      [SNAPSHOT_SELECT, []],
      ['FROM settings', [{ key: 'oversubscription_factor', value: 2 }]],
      [LEDGER, [{ cpu_milli: '2000', memory_mb: '4096', disk_mb: '20480' }]],
      [
        'FROM instance i',
        [
          {
            id: 'inst-1',
            entry_key: 'D01-01',
            product: 'EspoCRM',
            slug: 'crm',
            state: 'ready',
            resources: { cpu: 2, memoryMb: 4096, diskMb: 20480 },
          },
          {
            id: 'inst-2',
            entry_key: 'D02-01',
            product: null,
            slug: 'bare',
            state: 'deploying',
            resources: null,
          },
        ],
      ],
      ['INSERT INTO capacity_snapshot', []],
    ]);

    const snapshot = await service.snapshot();

    expect(snapshot.host).toEqual({ cpuCores: 8, memoryMb: 16_384, diskMb: expect.any(Number) });
    // The ledger, not the host total, is what "allocated" means.
    expect(snapshot.allocated).toEqual({ cpuCores: 2, memoryMb: 4_096, diskMb: 20_480 });
    expect(snapshot.oversubscriptionFactor).toBe(2);
    // FR-4.5: the thresholds are echoed in the snapshot so the board can draw the bands an R3 holder
    // cannot read from `settings`.
    expect(snapshot.thresholds).toEqual({ cpuPercent: 75, memoryPercent: 90, diskPercent: 85 });
    expect(snapshot.instanceUsage).toEqual([
      {
        instanceId: 'inst-1',
        entryKey: 'D01-01',
        product: 'EspoCRM',
        slug: 'crm',
        state: 'ready',
        cpuCores: 2,
        memoryMb: 4_096,
        diskMb: 20_480,
        diskQuotaMb: 20_480,
        // No sample exists, so the consumed figures are absent and `measuredAt` is null — never 0.
        measuredAt: null,
      },
      {
        // An instance that has not been given a shape yet is listed at zero, labelled by its entry
        // key, rather than being omitted from the board that is meant to explain the host.
        instanceId: 'inst-2',
        entryKey: 'D02-01',
        product: 'D02-01',
        slug: 'bare',
        state: 'deploying',
        cpuCores: 0,
        memoryMb: 0,
        diskMb: 0,
        diskQuotaMb: 0,
        measuredAt: null,
      },
    ]);
    expect(snapshot.forecast).toHaveLength(14);
    // The verdict names the axes that failed; a host with room names none.
    expect(snapshot.verdict.shortfall).toEqual([]);

    const insert = db.calls.find((call) => call.sql.includes('INSERT INTO capacity_snapshot'));
    expect(insert?.params[0]).toBe(snapshot.ts);
    expect(JSON.parse(String(insert?.params[1]))).toEqual(snapshot.host);
  });

  it('refuses with a coded problem when the host cannot be measured at all', async () => {
    const { service } = setup([['FROM capacity_snapshot ORDER BY ts DESC LIMIT 1', []]]);
    h.cpus.mockReturnValue([]);

    await expect(service.snapshot()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('record', () => {
  it('returns null instead of recording a host with no capacity', async () => {
    // Zeros would make every later admission look refused against a host that has no room at all.
    const { db, service } = setup();
    h.totalmem.mockReturnValue(0);

    await expect(service.record()).resolves.toBeNull();
    expect(db.calls).toHaveLength(0);
  });

  it('measures the instance-data volume before falling back to the working directory', async () => {
    const { db, service } = setup([
      ['FROM settings', []],
      [LEDGER, []],
      ['FROM instance i', []],
      ['INSERT INTO capacity_snapshot', []],
    ]);
    h.statfsSync.mockImplementation((path: unknown) => {
      if (path === '/var/lib/seamnex') throw new Error('not mounted');
      return { bsize: 4_096, blocks: 1_000_000, bavail: 250_000 };
    });

    const snapshot = await service.record();

    expect(snapshot?.diskPath).toBe(process.cwd());
    expect(db.calls.some((call) => call.sql.includes('INSERT INTO capacity_snapshot'))).toBe(true);
  });

  it('caps a WSL virtual disk at the volume that backs it', async () => {
    const { service } = setup([
      ['FROM settings', []],
      [LEDGER, []],
      ['FROM instance i', []],
      ['INSERT INTO capacity_snapshot', []],
    ]);
    h.readFileSync.mockImplementation((path: unknown) => {
      if (path === '/proc/sys/kernel/osrelease') return '6.18.58.1-microsoft-standard-WSL2\n';
      if (path === '/proc/mounts') return 'C:\\134 /mnt/c 9p rw,noatime 0 0\n';
      throw new Error('not linux');
    });
    // One-MiB blocks: a 983 GB virtual disk with 913 GB free, backed by a 488 GB volume holding 322.
    h.statfsSync.mockImplementation((path: unknown) =>
      path === '/mnt/c'
        ? { bsize: MIB, blocks: 500_000, bavail: 330_000 }
        : { bsize: MIB, blocks: 1_006_000, bavail: 935_000 },
    );

    const snapshot = await service.record();

    // 71 GB already written to the virtual disk plus the 322 GB it can still grow into.
    expect(snapshot?.host.diskMb).toBe(401_000);
    expect(snapshot?.diskAvailableMb).toBe(330_000);
    expect(snapshot?.diskPath).toBe('/var/lib/seamnex');
    expect(snapshot?.verdict.detail).toContain('capped at the 322.3 GB its backing volume');
  });

  it('keeps the caveat when the configured backing path is the same filesystem', async () => {
    // The dev stack always mounts a backing path, defaulting to the instance-data directory so a
    // native Linux host needs no special case. On WSL that default is not a backing volume, and
    // clamping to it would leave the VHDX ceiling looking usable.
    const { service } = setup(
      [
        ['FROM settings', []],
        [LEDGER, []],
        ['FROM instance i', []],
        ['INSERT INTO capacity_snapshot', []],
      ],
      { SEAMNEX_DISK_BACKING_PATH: '/run/seamnex/disk-backing' },
    );
    h.readFileSync.mockImplementation((path: unknown) => {
      if (path === '/proc/sys/kernel/osrelease') return '6.18.58.1-microsoft-standard-WSL2\n';
      throw new Error('not linux');
    });
    h.statfsSync.mockReturnValue({ bsize: MIB, blocks: 1_006_000, bavail: 935_000 });
    h.statSync.mockReturnValue({ dev: 7 });

    const snapshot = await service.record();

    expect(snapshot?.host.diskMb).toBe(1_006_000);
    expect(snapshot?.diskAvailableMb).toBe(935_000);
    expect(snapshot?.verdict.detail).toContain('Disk is a WSL virtual disk');
  });

  it('ignores a configured backing path on a non-WSL host', async () => {
    // The compose file passes the variable unconditionally; on native Linux the kernel is not WSL
    // and the measurement must stay exactly the filesystem's own capacity and free space.
    const { service } = setup(
      [
        ['FROM settings', []],
        [LEDGER, []],
        ['FROM instance i', []],
        ['INSERT INTO capacity_snapshot', []],
      ],
      { SEAMNEX_DISK_BACKING_PATH: '/run/seamnex/disk-backing' },
    );
    h.statfsSync.mockReturnValue({ bsize: MIB, blocks: 2_000_000, bavail: 1_000_000 });

    const snapshot = await service.record();

    expect(snapshot?.host.diskMb).toBe(2_000_000);
    expect(snapshot?.diskAvailableMb).toBe(1_000_000);
    expect(snapshot?.verdict.detail).not.toContain('WSL');
  });

  it('uses a configured backing path when the Windows volume is mounted elsewhere', async () => {
    // The control plane runs in a container, so the host's `/mnt/c` is invisible. Mounting it
    // read-only and naming that path is how admission counts the volume the VHDX grows into.
    const { service } = setup(
      [
        ['FROM settings', []],
        [LEDGER, []],
        ['FROM instance i', []],
        ['INSERT INTO capacity_snapshot', []],
      ],
      { SEAMNEX_DISK_BACKING_PATH: '/run/seamnex/disk-backing' },
    );
    h.readFileSync.mockImplementation((path: unknown) => {
      if (path === '/proc/sys/kernel/osrelease') return '6.18.58.1-microsoft-standard-WSL2\n';
      throw new Error('not linux');
    });
    h.statfsSync.mockImplementation((path: unknown) =>
      path === '/run/seamnex/disk-backing'
        ? { bsize: MIB, blocks: 500_000, bavail: 330_000 }
        : { bsize: MIB, blocks: 1_006_000, bavail: 935_000 },
    );

    const snapshot = await service.record();

    expect(snapshot?.host.diskMb).toBe(401_000);
    expect(snapshot?.verdict.detail).toContain('backing volume (/run/seamnex/disk-backing)');
  });

  it('states the virtual-disk caveat when the backing volume is out of reach', async () => {
    // The control plane runs in a container, where `/mnt/c` is not mounted: the kernel is still
    // WSL, but the volume the VHDX grows into cannot be measured. The figures are left alone and
    // the verdict says which number is which, rather than inventing a backing figure.
    const { service } = setup([
      ['FROM settings', []],
      [LEDGER, []],
      ['FROM instance i', []],
      ['INSERT INTO capacity_snapshot', []],
    ]);
    h.readFileSync.mockImplementation((path: unknown) => {
      if (path === '/proc/sys/kernel/osrelease') return '6.18.58.1-microsoft-standard-WSL2\n';
      if (path === '/proc/mounts') return 'overlay / overlay rw 0 0\n';
      throw new Error('not linux');
    });
    h.statfsSync.mockReturnValue({ bsize: MIB, blocks: 1_006_000, bavail: 935_000 });

    const snapshot = await service.record();

    expect(snapshot?.host.diskMb).toBe(1_006_000);
    expect(snapshot?.diskAvailableMb).toBe(935_000);
    expect(snapshot?.verdict.detail).toContain('Disk is a WSL virtual disk');
    expect(snapshot?.verdict.detail).toContain('admission cannot count that volume');
  });

  it('does not clamp a data directory that already sits on the Windows volume', async () => {
    const { service } = setup(
      [
        ['FROM settings', []],
        [LEDGER, []],
        ['FROM instance i', []],
        ['INSERT INTO capacity_snapshot', []],
      ],
      { SEAMNEX_INSTANCE_DATA_DIR: '/mnt/c/seamnex' },
    );
    h.readFileSync.mockImplementation((path: unknown) => {
      if (path === '/proc/sys/kernel/osrelease') return '6.18.58.1-microsoft-standard-WSL2\n';
      if (path === '/proc/mounts') return 'C:\\134 /mnt/c 9p rw,noatime 0 0\n';
      throw new Error('not linux');
    });
    h.statfsSync.mockReturnValue({ bsize: MIB, blocks: 500_000, bavail: 330_000 });

    const snapshot = await service.record();

    // The filesystem measured *is* the backing volume; there is no virtual disk in between.
    expect(snapshot?.host.diskMb).toBe(500_000);
    expect(snapshot?.diskPath).toBe('/mnt/c/seamnex');
  });

  it('reports measured consumption beside the declared shape, and drops a stale sample', async () => {
    const now = Date.now();
    const { service } = setup([
      ['FROM settings', []],
      [LEDGER, []],
      [
        'FROM instance i',
        [
          {
            id: 'inst-1',
            entry_key: 'D01-01',
            product: 'EspoCRM',
            slug: 'crm',
            state: 'ready',
            resources: { cpu: 2, memoryMb: 4_096, diskMb: 20_480 },
            sampled_at: new Date(now - 30_000),
            cpu_milli: 480,
            memory_mb: 1_200,
            disk_mb: 3_000,
            containers: 2,
          },
          {
            id: 'inst-2',
            entry_key: 'D01-01',
            product: 'EspoCRM',
            slug: 'stale',
            state: 'ready',
            resources: { cpu: 2, memoryMb: 4_096, diskMb: 20_480 },
            sampled_at: new Date(now - 60 * 60_000),
            cpu_milli: 1_900,
            memory_mb: 3_900,
            disk_mb: 19_000,
            containers: 2,
          },
        ],
      ],
      ['INSERT INTO capacity_snapshot', []],
    ]);

    const snapshot = await service.record();

    expect(snapshot?.instanceUsage[0]).toMatchObject({
      cpuCores: 2,
      cpuConsumedMilli: 480,
      memoryConsumedMb: 1_200,
      diskConsumedMb: 3_000,
      measuredAt: new Date(now - 30_000).toISOString(),
    });
    // A two-hour-old sample is not "current usage"; the board must show nothing rather than a figure
    // that stopped being true.
    expect(snapshot?.instanceUsage[1]?.cpuConsumedMilli).toBeUndefined();
    expect(snapshot?.instanceUsage[1]?.measuredAt).toBeNull();
  });

  it('treats a fresh sample with no containers as absent rather than as zero usage', async () => {
    const { service } = setup([
      ['FROM settings', []],
      [LEDGER, []],
      [
        'FROM instance i',
        [
          {
            id: 'inst-1',
            entry_key: 'D01-01',
            product: 'EspoCRM',
            slug: 'crm',
            state: 'ready',
            resources: { cpu: 2, memoryMb: 4_096, diskMb: 20_480 },
            sampled_at: new Date(Date.now() - 30_000),
            cpu_milli: 480,
            memory_mb: 1_200,
            disk_mb: 3_000,
            containers: 0,
          },
        ],
      ],
      ['INSERT INTO capacity_snapshot', []],
    ]);

    const snapshot = await service.record();

    // A recent timestamp alone is not a reading: with nothing running there is nothing measured.
    expect(snapshot?.instanceUsage[0]?.measuredAt).toBeNull();
    expect(snapshot?.instanceUsage[0]?.cpuConsumedMilli).toBeUndefined();
  });

  it('reports a fresh sample whose figures are null as zero consumed', async () => {
    const sampledAt = new Date(Date.now() - 30_000);
    const { service } = setup([
      ['FROM settings', []],
      [LEDGER, []],
      [
        'FROM instance i',
        [
          {
            id: 'inst-1',
            entry_key: 'D01-01',
            product: 'EspoCRM',
            slug: 'crm',
            state: 'ready',
            resources: { cpu: 2, memoryMb: 4_096, diskMb: 20_480 },
            sampled_at: sampledAt,
            cpu_milli: null,
            memory_mb: null,
            disk_mb: null,
            containers: 1,
          },
        ],
      ],
      ['INSERT INTO capacity_snapshot', []],
    ]);

    const snapshot = await service.record();

    // Containers are up and the sample is current, so a missing figure is zero usage with a
    // timestamp — not the "dash" a stale or container-less sample earns.
    expect(snapshot?.instanceUsage[0]).toMatchObject({
      cpuConsumedMilli: 0,
      memoryConsumedMb: 0,
      diskConsumedMb: 0,
      measuredAt: sampledAt.toISOString(),
    });
  });

  it('returns null when no filesystem can be measured', async () => {
    const { service } = setup();
    h.statfsSync.mockImplementation(() => {
      throw new Error('EACCES');
    });

    await expect(service.record()).resolves.toBeNull();
  });

  it('accepts a numeric oversubscription factor stored as text, and refuses an unusable one', async () => {
    const { service } = setup([
      ['FROM settings', [{ key: 'oversubscription_factor', value: '1.5' }]],
      [LEDGER, []],
      ['FROM instance i', []],
      ['INSERT INTO capacity_snapshot', []],
    ]);

    await expect(service.record()).resolves.toMatchObject({ oversubscriptionFactor: 1.5 });
  });

  it('falls back to the documented factor when the stored value is nonsense', async () => {
    for (const value of ['lots', 0.5, null]) {
      const { service } = setup([
        ['FROM settings', [{ key: 'oversubscription_factor', value }]],
        [LEDGER, []],
        ['FROM instance i', []],
        ['INSERT INTO capacity_snapshot', []],
      ]);

      await expect(service.record(), String(value)).resolves.toMatchObject({
        oversubscriptionFactor: 1.25,
      });
    }
  });

  it('reports a host measurement failure and records nothing', async () => {
    const { db, service } = setup();
    h.totalmem.mockImplementation(() => {
      throw 'sysinfo unavailable';
    });

    await expect(service.record()).resolves.toBeNull();
    expect(db.calls).toHaveLength(0);
  });
});

describe('admit', () => {
  it('judges against the persisted snapshot and the live ledger', async () => {
    const { service } = setup([
      [SNAPSHOT_SELECT, [{ ts: new Date(), per_instance: SNAPSHOT }]],
      [LEDGER, [{ cpu_milli: '3000', memory_mb: '9000', disk_mb: '30000' }]],
    ]);

    const decision = await service.admit({
      resources: { cpuMilli: 1_000, memoryMb: 1_024, diskMb: 1_024 },
    });

    expect(decision.source).toBe('snapshot');
    expect(decision.admissible).toBe(true);
    // The contract is integer milli-cores and whole mebibytes; a fraction here failed the preview's
    // own re-validation with `expected int`.
    for (const value of [
      decision.limits.cpuMilli,
      decision.limits.memoryMb,
      decision.limits.diskMb,
      decision.used.cpuMilli,
      decision.used.memoryMb,
      decision.used.diskMb,
    ]) {
      expect(Number.isInteger(value)).toBe(true);
    }
    expect(decision.shortfall).toEqual({ cpuMilli: 0, memoryMb: 0, diskMb: 0 });
  });

  it('reports a shortfall for a request that does not fit', async () => {
    const { service } = setup([
      [SNAPSHOT_SELECT, [{ ts: new Date(), per_instance: SNAPSHOT }]],
      [LEDGER, [{ cpu_milli: '60000', memory_mb: '40000', disk_mb: '900000' }]],
    ]);

    const decision = await service.admit({
      resources: { cpuMilli: 8_000, memoryMb: 8_192, diskMb: 20_480 },
    });

    expect(decision.admissible).toBe(false);
    expect(decision.shortfall.memoryMb).toBeGreaterThan(0);
    // Rounding at the boundary keeps the three figures in the payload consistent with each other.
    expect(decision.used.memoryMb - decision.limits.memoryMb).toBe(decision.shortfall.memoryMb);
  });

  it('probes the host when no snapshot has been recorded', async () => {
    const { service } = setup([
      [SNAPSHOT_SELECT, []],
      ['FROM settings', []],
      [LEDGER, []],
    ]);

    await expect(
      service.admit({ resources: { cpuMilli: 500, memoryMb: 512, diskMb: 1_024 } }),
    ).resolves.toMatchObject({ source: 'measured' });
  });

  it('excludes the instance being reconfigured from the ledger', async () => {
    const { db, service } = setup([
      [SNAPSHOT_SELECT, [{ ts: new Date(), per_instance: SNAPSHOT }]],
      [LEDGER, []],
    ]);

    await service.admit({
      instanceId: '6d1f2f0e-0000-4000-8000-000000000001',
      resources: { cpuMilli: 500, memoryMb: 512, diskMb: 1_024 },
    });

    const ledger = db.calls.find((call) => call.sql.includes(LEDGER));
    expect(ledger?.params).toEqual(['6d1f2f0e-0000-4000-8000-000000000001']);
  });

  it('refuses when neither a snapshot nor a measurement exists', async () => {
    const { service } = setup([
      [SNAPSHOT_SELECT, []],
      [LEDGER, []],
    ]);
    h.cpus.mockReturnValue([]);

    const decision = await service.admit({
      resources: { cpuMilli: 500, memoryMb: 512, diskMb: 1_024 },
    });

    expect(decision).toMatchObject({ admissible: false, source: 'unknown' });
  });

  it('treats a ledger row with no figures as an empty ledger', async () => {
    const { service } = setup([
      [SNAPSHOT_SELECT, [{ ts: new Date(), per_instance: SNAPSHOT }]],
      [LEDGER, []],
    ]);

    // `used` answers "what would be committed after this deployment": the ledger, the platform
    // reserve and the request itself, so an empty ledger is not the same as zero usage.
    await expect(
      service.admit({ resources: { cpuMilli: 100, memoryMb: 128, diskMb: 256 } }),
    ).resolves.toMatchObject({
      used: { cpuMilli: 1_100, memoryMb: 2_176, diskMb: 10_496 },
    });
  });
});

describe('reservations', () => {
  it('replaces the live hold in one transaction', async () => {
    const { db, service } = setup([
      ['SET released_at = now()', []],
      ['INSERT INTO capacity_reservation', []],
    ]);

    await service.reserve({
      instanceId: 'inst-1',
      resources: { cpuMilli: 2_000, memoryMb: 4_096, diskMb: 8_192 },
    });

    expect(h.withTransaction).toHaveBeenCalledOnce();
    const insert = db.calls.find((call) => call.sql.includes('INSERT INTO capacity_reservation'));
    expect(insert?.params).toEqual(['inst-1', 2_000, 4_096, 8_192]);
  });

  it('releases the live hold without deleting the history', async () => {
    const { db, service } = setup([['SET released_at = now()', []]]);

    await service.release('inst-1');

    expect(db.calls[0]?.sql).toContain('released_at IS NULL');
    expect(db.calls[0]?.params).toEqual(['inst-1']);
  });
});

describe('forecast', () => {
  it('extrapolates the admission utilisation of the current snapshot', async () => {
    const { service } = setup([[SNAPSHOT_SELECT, [{ ts: new Date(), per_instance: SNAPSHOT }]]]);

    const points = await service.forecast();

    expect(points).toHaveLength(14);
    expect(points[0]?.day).toBe('1');
    expect(points[13]?.day).toBe('14');
    // A point is a percentage of the admission limit, clamped to 0–100.
    for (const point of points) {
      for (const value of [point.cpuPercent, point.memoryPercent, point.diskPercent]) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });

  it('falls back to the admission decision when no snapshot can be produced', async () => {
    const { service } = setup([
      ['FROM capacity_snapshot ORDER BY ts DESC LIMIT 1', []],
      [LEDGER, []],
    ]);
    h.cpus.mockReturnValue([]);

    const points = await service.forecast();

    expect(points).toHaveLength(14);
    expect(points[0]?.day).toBe('1');
    // A host that could not be measured still gets a curve, clamped like every other one.
    for (const value of [points[0]?.cpuPercent, points[0]?.memoryPercent, points[0]?.diskPercent]) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(100);
    }
  });
});

describe('measurements', () => {
  it('reports capacity and free space of a filesystem', () => {
    h.statfsSync.mockReturnValue({ bsize: 1_024, blocks: 2_000_000, bavail: 1_000_000 });

    expect(measureDisk('/data')).toEqual({
      path: '/data',
      totalMb: 1_953,
      availableMb: 976,
    });
  });

  it('treats a filesystem with no capacity, or one it cannot read, as unmeasured', () => {
    h.statfsSync.mockReturnValue({ bsize: 1_024, blocks: 0, bavail: 0 });
    expect(measureDisk('/data')).toBeNull();

    h.statfsSync.mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(measureDisk('/data')).toBeNull();
  });

  it('prefers MemAvailable when the kernel exposes it', () => {
    h.readFileSync.mockReturnValue('MemTotal:  16777216 kB\nMemAvailable:  8388608 kB\n');

    expect(availableMemoryMb(16_384)).toBe(8_192);
  });

  it('falls back to libuv, then to zero, when /proc is not there', () => {
    expect(availableMemoryMb(16_384)).toBe(4_096);

    h.freemem.mockImplementation(() => {
      throw new Error('no sysinfo');
    });
    expect(availableMemoryMb(16_384)).toBe(0);
  });

  it('never reports more available memory than the host has', () => {
    h.readFileSync.mockReturnValue('MemAvailable:  8388608 kB\n');

    expect(availableMemoryMb(1_024)).toBe(1_024);
  });

  it('never reports a negative figure', () => {
    h.freemem.mockReturnValue(-1);

    expect(availableMemoryMb(16_384)).toBe(0);
  });
});
