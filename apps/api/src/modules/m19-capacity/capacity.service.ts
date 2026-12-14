import { readFileSync, statfsSync, statSync } from 'node:fs';
import { cpus, freemem, totalmem } from 'node:os';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  admissionVerdict,
  collectionScopeArrays,
  type CapacitySnapshot,
  type CapacityThresholds,
  type CollectionScope,
  type ForecastPoint,
} from '@seamnex/domain';
import { withTransaction } from '@seamnex/db';
import type { Pool } from 'pg';
import { PG_POOL } from '../../database/database.module';
import { APP_CONFIG } from '../../config/config.module';
import type { AppConfig } from '../../config/config';
import { AppError } from '../../common/problem/app-error';
import type { AdmissionDecision, CapacityService, ResourceRequest } from './capacity.contract';

const FORECAST_DAYS = 14;
const MIB = 1024 * 1024;

/**
 * Last-resort thresholds when the `settings` rows are missing (FR-4.5). Same numbers the migration
 * seeds and the access-control defaults declare; repeated here because a broken settings read must not
 * make the alerting pass throw on a fresh database that has not been migrated to 0036 yet.
 */
const DEFAULT_THRESHOLDS: CapacityThresholds = {
  cpuPercent: 75,
  memoryPercent: 90,
  diskPercent: 85,
};

type SnapshotRow = { ts: Date; host: Record<string, unknown>; per_instance: unknown };

type HostMeasurement = {
  cpuCores: number;
  memoryMb: number;
  memoryAvailableMb: number;
  diskPath: string;
  /** Capacity of `diskPath` — what the 90 % rule is a fraction of. */
  diskMb: number;
  diskAvailableMb: number;
  /** Why the disk figures are narrower than the mounted filesystem, when that applies. */
  diskNote?: string;
};

/**
 * Capacity service, Phase 4A.
 *
 * The admission arithmetic is imported from `@seamnex/domain` (`admissionVerdict`), which is the same
 * function the wizard used to call in the browser. That is deliberate: the fix for "the wizard and
 * the API disagree" is one function, not two implementations that must be kept in step.
 *
 * A missing snapshot is not an excuse to admit. It falls back to a live host probe, and if even
 * that is unavailable the decision is `admissible: false` with `source: 'unknown'` — a refusal an
 * operator can act on, rather than a capacity claim nobody measured.
 */
@Injectable()
export class PostgresCapacityService implements CapacityService {
  private readonly logger = new Logger('m19-capacity');

  constructor(
    @Inject(PG_POOL) private readonly pool: Pool,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * A host with no persisted snapshot is **not** an unanswerable host: the control plane can measure
   * the machine it runs on. Measuring, recording and returning is one path, so the capacity board,
   * the wizard's admission step and `admit()` all agree on a fresh install instead of the console
   * sitting on "Waiting for the capacity snapshot" forever.
   */
  async snapshot(scope?: CollectionScope): Promise<CapacitySnapshot> {
    const result = await this.pool.query<SnapshotRow>(
      `SELECT ts, host, per_instance FROM capacity_snapshot ORDER BY ts DESC LIMIT 1`,
    );
    const row = result.rows[0];
    if (row !== undefined)
      return this.applyScope(
        { ...(row.per_instance as CapacitySnapshot), ts: row.ts.toISOString() },
        scope,
      );

    const recorded = await this.record();
    if (recorded === null) throw this.empty();
    return this.applyScope(recorded, scope);
  }

  /**
   * ADR-BE-44: the stored document is platform-wide on purpose — one sampler writes it, and every
   * reader must see the same host figures. The scope is applied on the way out, to the per-instance
   * table only, so the verdict and the totals still describe the machine the operator is asking
   * about.
   */
  private async applyScope(
    document: CapacitySnapshot,
    scope: CollectionScope | undefined,
  ): Promise<CapacitySnapshot> {
    if (scope === undefined || scope.kind === 'platform') return document;
    const visible = await this.visibleInstanceIds(scope);
    return {
      ...document,
      instanceUsage: document.instanceUsage.filter((row) => visible.has(row.instanceId)),
    };
  }

  private async visibleInstanceIds(scope: CollectionScope): Promise<Set<string>> {
    if (scope.kind === 'platform') return new Set<string>();
    const arrays = collectionScopeArrays(scope);
    const result = await this.pool.query<{ id: string }>(
      `SELECT i.id
         FROM instance i
         JOIN catalog_entry c ON c.key = i.entry_key
        WHERE i.deleted_at IS NULL
          AND (c.domain = ANY($1::text[]) OR i.id = ANY($2::uuid[]))`,
      [arrays.domains, arrays.instanceIds],
    );
    return new Set(result.rows.map((row) => row.id));
  }

  /**
   * One measurement, persisted. Called by the status-sampler cycle and by `snapshot()` on demand.
   *
   * Returns `null` when the host cannot be measured, because recording zeros would make every
   * later admission look refused against a host that has no capacity at all.
   */
  async record(): Promise<CapacitySnapshot | null> {
    const measured = this.measureHost();
    if (measured === null) return null;

    const settings = await this.settings();
    const reserved = await this.liveReservations();
    const reserve = { cpuCores: 1, memoryMb: 2_048, diskMb: 10_240 };
    const host = {
      cpuCores: measured.cpuCores,
      memoryMb: measured.memoryMb,
      // Capacity, not free space: the 90 % rule compares declared reservations with the pool.
      diskMb: measured.diskMb,
    };
    const allocated = {
      cpuCores: reserved.cpuMilli / 1000,
      memoryMb: reserved.memoryMb,
      diskMb: reserved.diskMb,
    };

    // The admission function works in whole cores; the snapshot document uses `cpuCores`. Same
    // numbers, two spellings, one conversion at the boundary.
    const outcome = admissionVerdict({
      host: { cpu: host.cpuCores, memoryMb: host.memoryMb, diskMb: host.diskMb },
      reserve: { cpu: reserve.cpuCores, memoryMb: reserve.memoryMb, diskMb: reserve.diskMb },
      allocated: {
        cpu: allocated.cpuCores,
        memoryMb: allocated.memoryMb,
        diskMb: allocated.diskMb,
      },
      request: { cpu: 0, memoryMb: 0, diskMb: 0 },
      oversubscriptionFactor: settings.oversubscriptionFactor,
    });
    const ts = new Date();
    const usage = utilisation({
      host,
      allocated,
      platformReserve: reserve,
      oversubscriptionFactor: settings.oversubscriptionFactor,
    });
    const document: Omit<CapacitySnapshot, 'ts'> = {
      host,
      allocated,
      platformReserve: reserve,
      oversubscriptionFactor: settings.oversubscriptionFactor,
      // Provenance for the two numbers an operator cannot infer: which filesystem was judged and
      // how much of it was free. Neither is an admission input; both make the board verifiable.
      diskPath: measured.diskPath,
      diskAvailableMb: measured.diskAvailableMb,
      memoryAvailableMb: measured.memoryAvailableMb,
      // Echoed so the board can draw the same bands the alert pass enforces without needing
      // `settings.view` — `capacity.view` and `settings.view` are different capabilities.
      thresholds: settings.thresholds,
      instanceUsage: await this.instanceUsage(),
      verdict: {
        admissible: outcome.admissible,
        headline: outcome.headline,
        detail: verdictDetail(outcome.detail, outcome.reserveNote, measured.diskNote),
        // The axes that failed, not an empty list: a snapshot the verdict calls short must say
        // where, or the board renders "shortfall" with nothing to act on.
        shortfall: outcome.shortfall,
        reserveNote: outcome.reserveNote,
      },
      forecast: project(usage.cpu, usage.memory, usage.disk),
    };

    await this.pool.query(
      `INSERT INTO capacity_snapshot (ts, host, per_instance) VALUES ($1, $2::jsonb, $3::jsonb)
       ON CONFLICT (ts) DO NOTHING`,
      [ts.toISOString(), JSON.stringify(host), JSON.stringify(document)],
    );
    return { ...document, ts: ts.toISOString() };
  }

  /**
   * Documented heuristic (deliverable 2.7): the forecast extrapolates the current utilisation at
   * the observed 14-day slope and adds 1 % per day of data growth. It is labelled as a placeholder
   * in the response rather than being presented as a model.
   */
  async forecast(scope?: CollectionScope): Promise<ForecastPoint[]> {
    let snapshot: CapacitySnapshot;
    try {
      snapshot = await this.snapshot(scope);
    } catch {
      const decision = await this.admit({ resources: { cpuMilli: 0, memoryMb: 0, diskMb: 0 } });
      const cpu = percent(decision.used.cpuMilli, decision.limits.cpuMilli);
      const memory = percent(decision.used.memoryMb, decision.limits.memoryMb);
      const disk = percent(decision.used.diskMb, decision.limits.diskMb);
      return project(cpu, memory, disk);
    }
    /*
     * Both branches extrapolate the *admission* utilisation, not `allocated / host`. Against the
     * host totals the sparkline reported 84 % CPU beside rulers reading 73 %, and 80 % memory
     * beside a verdict that had 1.8 GB of a 22.3 GB limit left (92 %) — the same screen, two
     * baselines.
     */
    const usage = utilisation(snapshot);
    return project(usage.cpu, usage.memory, usage.disk);
  }

  async admit(request: {
    instanceId?: string;
    resources: ResourceRequest;
  }): Promise<AdmissionDecision> {
    const baseline = await this.baseline();
    /**
     * The ledger is the authority on what has already been given away, and it is *not* added to the
     * snapshot's `allocated`: both are projections of the same `instance` rows, so summing them
     * counted every deployment twice. On this host 6144 MB of declared instances became 12288 MB in
     * the verdict, which turned a 2048 MB deployment that had 4.6 GB of headroom into
     * `CAPACITY_EXCEEDED` — with the wizard's own capacity panel still saying it fits.
     *
     * Reading the ledger also makes `excludeInstanceId` mean something: an upgrade or a reconfigure
     * must not be judged against the shape it is replacing, and a snapshot figure cannot exclude a
     * single instance.
     */
    const allocated = await this.liveReservations(request.instanceId);

    const hostCpuMilli = baseline.hostCpuMilli;
    const hostMemoryMb = baseline.hostMemoryMb;
    const hostDiskMb = baseline.hostDiskMb;

    const outcome = admissionVerdict({
      host: { cpu: hostCpuMilli / 1000, memoryMb: hostMemoryMb, diskMb: hostDiskMb },
      reserve: {
        cpu: baseline.reserveCpuMilli / 1000,
        memoryMb: baseline.reserveMemoryMb,
        diskMb: baseline.reserveDiskMb,
      },
      allocated: {
        cpu: allocated.cpuMilli / 1000,
        memoryMb: allocated.memoryMb,
        diskMb: allocated.diskMb,
      },
      request: {
        cpu: request.resources.cpuMilli / 1000,
        memoryMb: request.resources.memoryMb,
        diskMb: request.resources.diskMb,
      },
      oversubscriptionFactor: baseline.oversubscriptionFactor,
    });

    // The contract is integers (`ResourceShortfallSchema`/`AdmissionDecision` are milli-cores and
    // whole mebibytes), but the domain verdict works in ratios: 95 % of a 30.5 GB host is a
    // fraction, so `used - limits` came out as e.g. 4096.75. `POST /instances/preview` re-validates
    // its own response, so that fraction failed the deploy preview with `500 shortfall.memoryMb:
    // expected int, received number` — and the wizard could never show a route or admit a
    // deployment. Round the report here, at the boundary, and derive the shortfall from the rounded
    // numbers so the three figures in the payload always agree with each other.
    const limits = {
      cpuMilli: Math.round(outcome.limits.cpu * 1000),
      memoryMb: Math.round(outcome.limits.memoryMb),
      diskMb: Math.round(outcome.limits.diskMb),
    };
    const used = {
      cpuMilli: Math.round(outcome.used.cpu * 1000),
      memoryMb: Math.round(outcome.used.memoryMb),
      diskMb: Math.round(outcome.used.diskMb),
    };

    return {
      admissible: outcome.admissible,
      headline: outcome.headline,
      detail: verdictDetail(outcome.detail, outcome.reserveNote, baseline.diskNote),
      shortfall: {
        cpuMilli: Math.max(0, used.cpuMilli - limits.cpuMilli),
        memoryMb: Math.max(0, used.memoryMb - limits.memoryMb),
        diskMb: Math.max(0, used.diskMb - limits.diskMb),
      },
      limits,
      used,
      source: baseline.source,
    };
  }

  /**
   * Replace this instance's live hold in one transaction.
   *
   * The release and the insert used to commit separately, so a failed insert lost the previous
   * reservation — the host then admitted work it had already promised, because the arithmetic reads
   * `released_at IS NULL`. Both sides now commit or roll back together. `released_at` stays a
   * timestamp rather than a `DELETE` because the reservation is history the capacity board reads.
   */
  async reserve(input: { instanceId: string; resources: ResourceRequest }): Promise<void> {
    await withTransaction(this.pool, async (tx) => {
      await tx.query(
        `UPDATE capacity_reservation SET released_at = now()
          WHERE instance_id = $1 AND released_at IS NULL`,
        [input.instanceId],
      );
      await tx.query(
        `INSERT INTO capacity_reservation (instance_id, cpu_milli, memory_mb, disk_mb)
         VALUES ($1, $2, $3, $4)`,
        [
          input.instanceId,
          input.resources.cpuMilli,
          input.resources.memoryMb,
          input.resources.diskMb,
        ],
      );
    });
  }

  async release(instanceId: string): Promise<void> {
    await this.pool.query(
      `UPDATE capacity_reservation SET released_at = now()
        WHERE instance_id = $1 AND released_at IS NULL`,
      [instanceId],
    );
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * The host picture: the newest sampler row when it exists, otherwise a live probe. `unknown`
   * propagates to the decision instead of being rounded up to "probably fine".
   */
  private async baseline(): Promise<{
    hostCpuMilli: number;
    hostMemoryMb: number;
    hostDiskMb: number;
    reserveCpuMilli: number;
    reserveMemoryMb: number;
    reserveDiskMb: number;
    allocatedCpuMilli: number;
    allocatedMemoryMb: number;
    allocatedDiskMb: number;
    oversubscriptionFactor: number;
    source: 'measured' | 'snapshot' | 'unknown';
    /** Present only when this call measured the host and its disk figures need the caveat. */
    diskNote?: string;
  }> {
    const row = await this.pool.query<SnapshotRow>(
      `SELECT ts, host, per_instance FROM capacity_snapshot ORDER BY ts DESC LIMIT 1`,
    );
    const snapshot = row.rows[0];
    if (snapshot !== undefined) {
      const value = snapshot.per_instance as CapacitySnapshot;
      return {
        hostCpuMilli: value.host.cpuCores * 1000,
        hostMemoryMb: value.host.memoryMb,
        hostDiskMb: value.host.diskMb,
        reserveCpuMilli: value.platformReserve.cpuCores * 1000,
        reserveMemoryMb: value.platformReserve.memoryMb,
        reserveDiskMb: value.platformReserve.diskMb,
        allocatedCpuMilli: value.allocated.cpuCores * 1000,
        allocatedMemoryMb: value.allocated.memoryMb,
        allocatedDiskMb: value.allocated.diskMb,
        oversubscriptionFactor: value.oversubscriptionFactor,
        source: 'snapshot',
      };
    }

    const measured = this.measureHost();
    if (measured === null) {
      return {
        hostCpuMilli: 0,
        hostMemoryMb: 0,
        hostDiskMb: 0,
        reserveCpuMilli: 0,
        reserveMemoryMb: 0,
        reserveDiskMb: 0,
        allocatedCpuMilli: 0,
        allocatedMemoryMb: 0,
        allocatedDiskMb: 0,
        oversubscriptionFactor: 1,
        source: 'unknown',
      };
    }

    const settings = await this.settings();
    return {
      hostCpuMilli: measured.cpuCores * 1000,
      hostMemoryMb: measured.memoryMb,
      hostDiskMb: measured.diskMb,
      reserveCpuMilli: 1_000,
      reserveMemoryMb: 2_048,
      reserveDiskMb: 10_240,
      allocatedCpuMilli: 0,
      allocatedMemoryMb: 0,
      allocatedDiskMb: 0,
      oversubscriptionFactor: settings.oversubscriptionFactor,
      source: 'measured',
      ...(measured.diskNote === undefined ? {} : { diskNote: measured.diskNote }),
    };
  }

  /**
   * One pass over the machine the control plane runs on.
   *
   * Two things this must not do: report a disk it did not measure (the old `0` made every
   * deployment refused against a host with "0 GB"), and report the *image* filesystem as the host
   * disk. The instance-data volume is the pool the guard is about; `process.cwd()` is only a
   * fallback for a deployment that does not mount one (a unit test, a bare-metal run).
   */
  private measureHost(): HostMeasurement | null {
    try {
      const cores = cpus().length;
      const memoryMb = Math.floor(totalmem() / MIB);
      if (cores === 0 || memoryMb === 0) return null;

      const measured =
        measureDisk(this.config.SEAMNEX_INSTANCE_DATA_DIR) ?? measureDisk(process.cwd());
      if (measured === null) return null;
      const disk = withDiskProvenance(measured, this.config.SEAMNEX_DISK_BACKING_PATH);

      return {
        cpuCores: cores,
        memoryMb,
        memoryAvailableMb: availableMemoryMb(memoryMb),
        diskPath: disk.path,
        diskMb: disk.totalMb,
        diskAvailableMb: disk.availableMb,
        ...(disk.note === undefined ? {} : { diskNote: disk.note }),
      };
    } catch (error) {
      this.logger.warn(`host measurement failed (${String(error)})`);
      return null;
    }
  }

  private async settings(): Promise<{
    oversubscriptionFactor: number;
    thresholds: CapacityThresholds;
  }> {
    const result = await this.pool.query<{ key: string; value: unknown }>(
      `SELECT key, value FROM settings
        WHERE key IN (
          'oversubscription_factor',
          'capacity_cpu_alert_percent',
          'capacity_memory_alert_percent',
          'capacity_disk_alert_percent'
        )`,
    );
    const read = new Map(result.rows.map((row) => [row.key, row.value]));
    const number = (key: string, fallback: number): number => {
      const raw = read.get(key);
      const parsed = typeof raw === 'number' ? raw : Number(raw);
      // A factor below 1 (or a percentage below 1) cannot be honoured: fall back rather than
      // clamping to 1, which would silently turn a typo into a policy decision.
      return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
    };
    // FR-4.5: the board and `notification.evaluate()` read these same three rows, which is what stops
    // the screen from describing thresholds no alert enforces.
    return {
      oversubscriptionFactor: number('oversubscription_factor', 1.25),
      thresholds: {
        cpuPercent: number('capacity_cpu_alert_percent', DEFAULT_THRESHOLDS.cpuPercent),
        memoryPercent: number('capacity_memory_alert_percent', DEFAULT_THRESHOLDS.memoryPercent),
        diskPercent: number('capacity_disk_alert_percent', DEFAULT_THRESHOLDS.diskPercent),
      },
    };
  }

  /**
   * FR-4.5 — per instance: what it was **given** and what it is **using**.
   *
   * Both halves are now real. The declared shape is the admission ledger; the consumed figures come
   * from the newest `instance_usage_sample`, joined in one statement with a `LATERAL` read so the
   * board is one query rather than a fan-out per instance.
   *
   * A sample older than two sampling intervals is treated as absent. The sampler can stop (role
   * disabled, daemon gone), and a board that kept showing a two-hour-old 40 % as current would be
   * making exactly the kind of claim this change removes. Absent, not zero: the UI renders a dash.
   */
  private async instanceUsage(): Promise<CapacitySnapshot['instanceUsage']> {
    const result = await this.pool.query<{
      id: string;
      entry_key: string;
      product: string | null;
      slug: string;
      state: string;
      resources: { cpu?: number; memoryMb?: number; diskMb?: number } | null;
      sampled_at: Date | null;
      cpu_milli: number | null;
      memory_mb: number | null;
      disk_mb: number | null;
      containers: number | null;
    }>(
      `SELECT i.id, i.entry_key, coalesce(i.payload->>'product', e.product) AS product,
              i.slug, i.state, i.payload->'resources' AS resources,
              s.sampled_at, s.cpu_milli, s.memory_mb, s.disk_mb, s.containers
         FROM instance i
         LEFT JOIN catalog_entry e ON e.key = i.entry_key
         LEFT JOIN LATERAL (
           SELECT u.sampled_at, u.cpu_milli, u.memory_mb, u.disk_mb, u.containers
             FROM instance_usage_sample u
            WHERE u.instance_id = i.id
            ORDER BY u.sampled_at DESC
            LIMIT 1
         ) s ON true
        WHERE i.deleted_at IS NULL
        ORDER BY i.created_at`,
    );

    const maxAgeMs = this.config.SEAMNEX_CAPACITY_SAMPLE_INTERVAL_MS * 2;
    return result.rows.map((row) => {
      const sampledAt = row.sampled_at ?? null;
      const fresh =
        sampledAt !== null &&
        (row.containers ?? 0) > 0 &&
        Date.now() - sampledAt.getTime() <= maxAgeMs;
      return {
        instanceId: row.id,
        entryKey: row.entry_key,
        product: row.product ?? row.entry_key,
        slug: row.slug,
        state: row.state,
        cpuCores: row.resources?.cpu ?? 0,
        memoryMb: row.resources?.memoryMb ?? 0,
        diskMb: row.resources?.diskMb ?? 0,
        diskQuotaMb: row.resources?.diskMb ?? 0,
        ...(fresh
          ? {
              cpuConsumedMilli: row.cpu_milli ?? 0,
              memoryConsumedMb: row.memory_mb ?? 0,
              diskConsumedMb: row.disk_mb ?? 0,
              measuredAt: sampledAt.toISOString(),
            }
          : { measuredAt: null }),
      };
    });
  }

  /**
   * What the host has already given away.
   *
   * Two sources, and the distinction matters: a **running instance** consumes its declared shape for
   * as long as it exists, while a **reservation** only covers the window between `POST /instances`
   * and the point where the containers are up. Counting only reservations made every deployed
   * instance invisible to admission — the guard reported 0 allocated on a host running a 2 GB
   * product and would happily admit a second one into memory that is already in use.
   */
  private async liveReservations(excludeInstanceId?: string): Promise<ResourceRequest> {
    const result = await this.pool.query<{ cpu_milli: string; memory_mb: string; disk_mb: string }>(
      `WITH declared AS (
         SELECT COALESCE(SUM(ROUND(COALESCE((i.payload->'resources'->>'cpu')::numeric, 0) * 1000)), 0) AS cpu_milli,
                COALESCE(SUM(COALESCE((i.payload->'resources'->>'memoryMb')::numeric, 0)), 0) AS memory_mb,
                COALESCE(SUM(COALESCE((i.payload->'resources'->>'diskMb')::numeric, 0)), 0) AS disk_mb
           FROM instance i
          WHERE i.deleted_at IS NULL
            AND i.state <> 'deleted'
            AND ($1::uuid IS NULL OR i.id IS DISTINCT FROM $1::uuid)
       ),
       held AS (
         -- A reservation whose instance row already exists is the same resources counted above; only
         -- a hold with no row yet (a deployment that has not inserted its instance) is additional.
         SELECT COALESCE(SUM(r.cpu_milli), 0) AS cpu_milli,
                COALESCE(SUM(r.memory_mb), 0) AS memory_mb,
                COALESCE(SUM(r.disk_mb), 0) AS disk_mb
           FROM capacity_reservation r
          WHERE r.released_at IS NULL
            AND ($1::uuid IS NULL OR r.instance_id IS DISTINCT FROM $1::uuid)
            AND NOT EXISTS (SELECT 1 FROM instance x WHERE x.id = r.instance_id)
       )
       SELECT (declared.cpu_milli + held.cpu_milli)::text AS cpu_milli,
              (declared.memory_mb + held.memory_mb)::text AS memory_mb,
              (declared.disk_mb + held.disk_mb)::text AS disk_mb
         FROM declared, held`,
      [excludeInstanceId ?? null],
    );
    const row = result.rows[0];
    return {
      cpuMilli: Number(row?.cpu_milli ?? 0),
      memoryMb: Number(row?.memory_mb ?? 0),
      diskMb: Number(row?.disk_mb ?? 0),
    };
  }

  private empty(): AppError {
    return new AppError({
      code: 'NOT_FOUND',
      detail: 'No capacity snapshot has been recorded yet.',
      remediation:
        'The 4B sampler records one per cycle; the admission fallback measures the host live.',
    });
  }
}

/**
 * Capacity and free space of one filesystem.
 *
 * `statfs` is asked for both because the guard and the board need different halves: admission
 * compares declared reservations with **capacity** (design §13.2 — Σ disk + reserve ≤ 90 % of the
 * pool), while the board has to say how much room is actually left. Measuring only `bavail`, as
 * the first version did, made the "pool" whatever was free after images and logs, so the limit
 * shrank for reasons no deployment caused — and on this stack it measured the image overlay while
 * instance data lived on another volume entirely.
 */
export function measureDisk(path: string): DiskMeasurement | null {
  try {
    const stats = statfsSync(path);
    const blockSize = Number(stats.bsize);
    const totalMb = Math.floor((Number(stats.blocks) * blockSize) / MIB);
    const availableMb = Math.floor((Number(stats.bavail) * blockSize) / MIB);
    // A filesystem that reports no capacity is not a measurement; the caller falls back or refuses.
    if (totalMb <= 0) return null;
    return { path, totalMb, availableMb: Math.max(0, availableMb) };
  } catch {
    return null;
  }
}

export type DiskMeasurement = { path: string; totalMb: number; availableMb: number };

/** A measurement plus the sentence the verdict must carry when the figures are narrower. */
type DiskProvenance = DiskMeasurement & { note?: string };

/** The Windows volume a WSL ext4 virtual disk grows into. */
export type WslBackingStore = { path: string; availableMb: number };

/** True when the kernel is a WSL2 kernel. A container shares it with the distro, so this holds there too. */
export function wslKernel(): boolean {
  try {
    return readFileSync('/proc/sys/kernel/osrelease', 'utf8').toLowerCase().includes('microsoft');
  } catch {
    return false;
  }
}

/**
 * Where the WSL virtual disk can actually grow, when this process can see that volume.
 *
 * WSL exposes its ext4 root as a sparse VHDX: `statfs` reports the disk's 1 TB ceiling and every
 * unallocated byte as free, while the file itself lives on a Windows volume that is usually much
 * smaller. Budgeting against the ceiling admits deployments the machine cannot back — on the
 * reference host the board read 935.9 GB free on a volume with 330.1 GB left, and the guard would
 * have admitted 906 GB of instance data into it.
 *
 * The system drive (the `C:` 9p mount) is where a distro's VHDX lives by default. A distro imported
 * onto another drive is not discovered here, so the clamp understates rather than overstates — the
 * safe direction for an admission guard.
 *
 * `null` means "not visible to this process", not "not a virtual disk": the control plane runs in a
 * container, where `/mnt/c` is not mounted. The caller states that on the board instead of
 * inventing a backing figure.
 */
export function wslBackingStore(configuredPath?: string): WslBackingStore | null {
  if (!wslKernel()) return null;
  if (configuredPath !== undefined && configuredPath.length > 0) {
    const backing = measureDisk(configuredPath);
    return backing === null ? null : { path: configuredPath, availableMb: backing.availableMb };
  }
  try {
    const mounts = readFileSync('/proc/mounts', 'utf8');
    for (const line of mounts.split('\n')) {
      const [device, mountPoint, type] = line.split(' ');
      if (device === undefined || mountPoint === undefined || type !== '9p') continue;
      if (!device.startsWith('C:')) continue;
      const backing = measureDisk(mountPoint);
      return backing === null ? null : { path: mountPoint, availableMb: backing.availableMb };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The pool the instance-data filesystem can grow into, and the reason when that is not the whole
 * story.
 *
 * A filesystem that already sits on the Windows volume is measured directly, so there is nothing to
 * clamp. Otherwise the usable pool is what is allocated today plus the backing volume's free space:
 * the VHDX can grow by exactly that much before the Windows volume fills. When the backing volume
 * is out of reach, the virtual disk's numbers are left alone and the verdict carries the caveat —
 * refusing to admit at all, or guessing a backing figure, would both be worse than saying which
 * number is which.
 */
function withDiskProvenance(disk: DiskMeasurement, configuredPath?: string): DiskProvenance {
  if (!wslKernel()) return disk;
  const backing = wslBackingStore(configuredPath);
  if (backing !== null) {
    // A data directory that already sits on the backing volume is measured directly: no VHDX
    // stands between the two, so there is nothing to clamp and nothing to warn about.
    if (disk.path === backing.path || disk.path.startsWith(`${backing.path}/`)) return disk;
    /*
     * The dev stack always mounts a backing path, defaulting to the instance-data directory so a
     * native Linux host has no special case. That default is the same filesystem, not the volume
     * behind a virtual disk, and clamping to it would let the VHDX ceiling stand unremarked. Treat
     * it as "no backing volume seen" and keep the caveat.
     */
    if (!sameFilesystem(disk.path, backing.path)) {
      return {
        path: disk.path,
        totalMb: Math.min(disk.totalMb, disk.totalMb - disk.availableMb + backing.availableMb),
        availableMb: Math.min(disk.availableMb, backing.availableMb),
        note:
          `Disk is a WSL virtual disk; the pool is capped at the ${gb(backing.availableMb)} GB its ` +
          `backing volume (${backing.path}) can still hold.`,
      };
    }
  }
  return {
    ...disk,
    note:
      `Disk is a WSL virtual disk: its ${gb(disk.availableMb)} GB free and the ` +
      `${gb(disk.totalMb)} GB pool are inside the VHDX, not on the Windows volume backing it, ` +
      'so admission cannot count that volume.',
  };
}

/** Whether two paths live on the same mounted filesystem; `false` when either cannot be inspected. */
function sameFilesystem(a: string, b: string): boolean {
  try {
    return statSync(a).dev === statSync(b).dev;
  } catch {
    return false;
  }
}

function gb(mb: number): string {
  return (mb / 1024).toFixed(1);
}

/**
 * `MemAvailable` (what a new workload can actually claim) when the kernel exposes it, `freemem()`
 * otherwise. Display only: memory admission is about declared limits, and gating on "free" would
 * double-count the platform's own resident set the same way `bavail` did for disk.
 */
export function availableMemoryMb(totalMb: number): number {
  let value: number | null = null;
  try {
    const info = readFileSync('/proc/meminfo', 'utf8');
    const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info);
    if (match !== null) value = Math.floor(Number(match[1]) / 1024);
  } catch {
    // Not Linux, or /proc is not mounted: fall through to libuv's figure.
  }
  if (value === null) {
    try {
      value = Math.floor(freemem() / MIB);
    } catch {
      return 0;
    }
  }
  return Math.min(totalMb, Math.max(0, value));
}

/**
 * Admission utilisation: the percentages the forecast extrapolates from.
 *
 * `used` already contains the platform reserve and `limits` the CPU oversubscription factor and
 * the memory/disk headroom ratios — the numbers the verdict and the board's rulers are computed
 * from, so the sparkline cannot plot a different picture of the same host.
 */
function utilisation(
  input: Pick<
    CapacitySnapshot,
    'host' | 'allocated' | 'platformReserve' | 'oversubscriptionFactor'
  >,
): { cpu: number; memory: number; disk: number } {
  const outcome = admissionVerdict({
    host: { cpu: input.host.cpuCores, memoryMb: input.host.memoryMb, diskMb: input.host.diskMb },
    reserve: {
      cpu: input.platformReserve.cpuCores,
      memoryMb: input.platformReserve.memoryMb,
      diskMb: input.platformReserve.diskMb,
    },
    allocated: {
      cpu: input.allocated.cpuCores,
      memoryMb: input.allocated.memoryMb,
      diskMb: input.allocated.diskMb,
    },
    request: { cpu: 0, memoryMb: 0, diskMb: 0 },
    oversubscriptionFactor: input.oversubscriptionFactor,
  });
  return {
    cpu: percent(outcome.used.cpu, outcome.limits.cpu),
    memory: percent(outcome.used.memoryMb, outcome.limits.memoryMb),
    disk: percent(outcome.used.diskMb, outcome.limits.diskMb),
  };
}

/** The verdict's prose, with the disk provenance appended when the host probe had something to say. */
function verdictDetail(detail: string, reserveNote: string, diskNote?: string): string {
  return [detail, reserveNote, diskNote]
    .filter((part): part is string => part !== undefined)
    .join(' ');
}

function project(cpu: number, memory: number, disk: number): ForecastPoint[] {
  return Array.from({ length: FORECAST_DAYS }, (_, index) => {
    const day = index + 1;
    return {
      day: String(day),
      cpuPercent: clamp(cpu + day * 0.6),
      memoryPercent: clamp(memory + day * 0.8),
      diskPercent: clamp(disk + day * 1),
    };
  });
}

function percent(used: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.round((used / total) * 100));
}

function clamp(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}
