import type { AuditEvent, AuditProof } from '@seamnex/domain';
import { at, daysAgo } from './context';

const ZERO_HASH = `sha256:${'0'.repeat(64)}`;

/** The sequence the fixture chain starts at; the document publishes the same numbering. */
const FIRST_SEQ = 7741;

/**
 * Deterministic link hash, in the same spirit as `digestFor` in `catalog-seed.ts`: 32 rounds of two
 * hex characters fill a 64-character digest without randomness. The document states the production
 * rule (`sha256(prevHash + "\n" + canonicalJson(row))`); the fixture cannot reproduce those values
 * because its `at` values are live timestamps rather than the document's `T0-26h` placeholders, so it
 * mints its own chain and every row's `prevHash` still equals its predecessor's `hash`.
 */
function hashFor(seq: number): string {
  let body = '';
  for (let i = 0; i < 32; i += 1) {
    body += ((seq * 37 + i * 53) % 256).toString(16).padStart(2, '0');
  }
  return `sha256:${body}`;
}

type EventSeed = {
  minutesAgo: number;
  actorType: AuditEvent['actorType'];
  actorId: string;
  actorName: string;
  action: string;
  targetType: string;
  targetId: string;
  targetLabel: string;
  outcome: AuditEvent['outcome'];
  detail: string;
  subjectRef: string;
};

/** Twelve events, ascending. Actors are the role identities from `identity.ts`. */
const SEEDS: EventSeed[] = [
  {
    minutesAgo: 26 * 60,
    actorType: 'system',
    actorId: 'scheduler',
    actorName: 'Scheduler',
    action: 'workflow.run.failed',
    targetType: 'workflow',
    targetId: 'wf-lead-capture',
    targetLabel: 'Marketing-qualified lead → ERPNext sales order',
    outcome: 'failure',
    detail: 'Lead capture run run-9102 failed after 3 retries (HTTP 429); failure queue notified.',
    subjectRef: 'sub_sys',
  },
  {
    minutesAgo: 24 * 60,
    actorType: 'user',
    actorId: 'usr-r1-platform-admin',
    actorName: 'Platform Administrator',
    action: 'instance.env.changed',
    targetType: 'instance',
    targetId: 'inst-marketing',
    targetLabel: 'D02-01 Mautic',
    outcome: 'success',
    detail:
      'MAUTIC_SITE_URL updated; recreate required; diff recorded in render set rs-marketing-7.2.4.',
    subjectRef: 'sub_7a1c',
  },
  {
    minutesAgo: 20 * 60,
    actorType: 'service',
    actorId: 'credential-broker',
    actorName: 'Credential broker',
    action: 'credential.use',
    targetType: 'workflow',
    targetId: 'wf-deal-to-project',
    targetLabel: 'Won deal → project kickoff',
    outcome: 'success',
    detail:
      'Scoped credential cs-301 used for work_packages.write; secret not exposed to the author.',
    subjectRef: 'sub_svc',
  },
  {
    minutesAgo: 9 * 60,
    actorType: 'system',
    actorId: 'backup-runner',
    actorName: 'Backup runner',
    action: 'backup.completed',
    targetType: 'instance',
    targetId: 'inst-projects',
    targetLabel: 'D09-01 OpenProject',
    outcome: 'success',
    detail: 'Database-consistent dump plus volume capture; 4.4 GB; verification queued.',
    subjectRef: 'sub_sys',
  },
  {
    minutesAgo: 5 * 60,
    actorType: 'system',
    actorId: 'backup-runner',
    actorName: 'Backup runner',
    action: 'backup.completed',
    targetType: 'instance',
    targetId: 'inst-marketing',
    targetLabel: 'D02-01 Mautic',
    outcome: 'success',
    detail: 'Database-consistent dump plus volume capture; 1.8 GB; verification queued.',
    subjectRef: 'sub_sys',
  },
  {
    minutesAgo: 4 * 60,
    actorType: 'system',
    actorId: 'backup-runner',
    actorName: 'Backup runner',
    action: 'backup.completed',
    targetType: 'instance',
    targetId: 'inst-erp',
    targetLabel: 'D06-01 ERPNext',
    outcome: 'success',
    detail: 'Database-consistent dump plus volume capture; 12.6 GB; verification queued.',
    subjectRef: 'sub_sys',
  },
  {
    minutesAgo: 120,
    actorType: 'user',
    actorId: 'usr-r1-platform-admin',
    actorName: 'Platform Administrator',
    action: 'instance.upgrade.failed',
    targetType: 'instance',
    targetId: 'inst-krayin',
    targetLabel: 'D01-02 Krayin CRM',
    outcome: 'failure',
    detail:
      'Upgrade to 2.2.8 failed readiness after 300 s; error_code HEALTHCHECK_FAILED; rollback offered.',
    subjectRef: 'sub_7a1c',
  },
  {
    minutesAgo: 110,
    actorType: 'user',
    actorId: 'usr-r1-platform-admin',
    actorName: 'Platform Administrator',
    action: 'instance.rollback.succeeded',
    targetType: 'instance',
    targetId: 'inst-krayin',
    targetLabel: 'D01-02 Krayin CRM',
    outcome: 'success',
    detail: 'Rolled back to 2.2.0 from render set rs-krayin-220; readiness passed.',
    subjectRef: 'sub_7a1c',
  },
  {
    minutesAgo: 45,
    actorType: 'user',
    actorId: 'usr-r3-revenue-owner',
    actorName: 'Revenue Operations Owner',
    action: 'breakglass.approved',
    targetType: 'instance',
    targetId: 'inst-krayin',
    targetLabel: 'D01-02 Krayin CRM',
    outcome: 'success',
    detail: 'bg-2291 approved read-only for 60 minutes with a recorded justification.',
    subjectRef: 'sub_2b90',
  },
  {
    minutesAgo: 38,
    actorType: 'user',
    actorId: 'usr-r4-project-admin',
    actorName: 'Project Administrator',
    action: 'workflow.draft.saved',
    targetType: 'workflow',
    targetId: 'wf-onboarding-to-project',
    targetLabel: 'New employee → onboarding work package',
    outcome: 'success',
    detail:
      'Draft v2 saved with one validation error; activation blocked until the credential scope is widened.',
    subjectRef: 'sub_4d18',
  },
  {
    minutesAgo: 30,
    actorType: 'system',
    actorId: 'scheduler',
    actorName: 'Scheduler',
    action: 'maintenance.started',
    targetType: 'instance',
    targetId: 'inst-insights',
    targetLabel: 'D11-02 Redash',
    outcome: 'success',
    detail: 'mw-441 started; alert suppression active until T0+90m.',
    subjectRef: 'sub_sys',
  },
  {
    minutesAgo: 18,
    actorType: 'user',
    actorId: 'usr-r1-platform-admin',
    actorName: 'Platform Administrator',
    action: 'auth.session.started',
    targetType: 'platform',
    targetId: 'local',
    targetLabel: 'Local platform session',
    outcome: 'success',
    detail: 'WebAuthn assertion verified; session idle limit 30 minutes.',
    subjectRef: 'sub_7a1c',
  },
];

/** Sequence increases with time, so appended events are always the newest. */
export const AUDIT_EVENTS: AuditEvent[] = [...SEEDS].reverse().map((seed, index) => {
  const seq = FIRST_SEQ + index;
  return {
    seq,
    id: `evt-${String(seq).padStart(5, '0')}`,
    ts: at(-seed.minutesAgo),
    actorType: seed.actorType,
    actorId: seed.actorId,
    actorName: seed.actorName,
    action: seed.action,
    targetType: seed.targetType,
    targetId: seed.targetId,
    targetLabel: seed.targetLabel,
    outcome: seed.outcome,
    detail: seed.detail,
    subjectRef: seed.subjectRef,
    prevHash: seq === FIRST_SEQ ? ZERO_HASH : hashFor(seq - 1),
    hash: hashFor(seq),
  };
});

/** Deterministic link hash used by appended events, so `auditProof()` resolves for them too. */
export function auditHashFor(seq: number): string {
  return hashFor(seq);
}

export const AUDIT_ZERO_HASH = ZERO_HASH;

export function auditProof(seq: number): AuditProof {
  return {
    seq,
    hash: hashFor(seq),
    prevHash: seq === FIRST_SEQ ? ZERO_HASH : hashFor(seq - 1),
    algorithm: 'SHA-256 hash chain',
    chainValid: true,
    verifiedAt: at(-8),
    // The daily anchor is the day the chain was last anchored, so it follows the fixture clock.
    anchoredDay: daysAgo(0).slice(0, 10),
    // NFR-4.10: the shape the API stores — `ed25519:<keyId>:<base64url>` — not a plausible-looking
    // random string, and the demo reports it as verified.
    anchorSignature: 'ed25519:0f3c9a7d21b45e68:c2lnbmV4LWFuY2hvci1zaWduYXR1cmU',
    anchorSignatureValid: true,
    path: [
      { seq: FIRST_SEQ, hash: hashFor(FIRST_SEQ) },
      {
        seq: Math.ceil((FIRST_SEQ + seq) / 2),
        hash: hashFor(Math.ceil((FIRST_SEQ + seq) / 2)),
      },
      { seq, hash: hashFor(seq) },
    ],
  };
}

/**
 * One anchor per day the chain covers, newest first. Derived from the events, so an anchor can only
 * name a sequence and a hash the trail actually holds.
 */
const anchorByDay = AUDIT_EVENTS.reduce<Map<string, AuditEvent>>((days, event) => {
  const day = event.ts.slice(0, 10);
  const existing = days.get(day);
  if (existing === undefined || existing.seq < event.seq) days.set(day, event);
  return days;
}, new Map());

export const AUDIT_ANCHORS = [...anchorByDay.entries()]
  .sort(([left], [right]) => (left < right ? 1 : -1))
  .map(([day, newest]) => ({
    day,
    lastSeq: newest.seq,
    lastHash: newest.hash,
    storedAt: newest.ts,
  }));
