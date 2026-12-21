import type { InstanceLogLine } from '@seamnex/domain';
import { maskText } from '../../common/logging/masking';

/**
 * VictoriaLogs query adapter for the platform's per-instance log history (FR-2.6, AC-45, NFR-6.7).
 *
 * The store is reached over its HTTP API:
 *   - `POST /select/logsql/query` with form-encoded `query`, `start` and `end`;
 *   - responses are JSON lines, one object per matching log entry.
 *
 * The caller's filter is a literal substring match on `_msg`. Quotes and backslashes are escaped
 * before the value enters the quoted LogsQL string, and the stream selector is built only from the
 * UUID the caller validated, so untrusted text cannot widen the query.
 */
export type VictoriaLogsQueryInput = {
  instanceId: string;
  sinceMinutes: number;
  limit: number;
  filter?: string | undefined;
  now?: number | undefined;
};

/** Query parameters for one per-instance log query. `now` is injectable for deterministic tests. */
export function buildVictoriaLogsQuery(input: VictoriaLogsQueryInput): URLSearchParams {
  const end = input.now ?? Date.now();
  const start = end - input.sinceMinutes * 60_000;
  const substring = literalSubstring(input.filter);
  const query = [
    `{instance="${escapeQuoted(input.instanceId)}"}`,
    substring.length > 0 ? `*${substring}*` : '',
    '| sort by (_time) desc',
    `| limit ${input.limit}`,
  ]
    .filter((part) => part.length > 0)
    .join(' ');
  return new URLSearchParams({
    query,
    start: new Date(start).toISOString(),
    end: new Date(end).toISOString(),
  });
}

/**
 * A caller's search text as a quoted LogsQL substring token, or empty when there is nothing to
 * search for. Length-capped to match the route contract and escaped so it cannot terminate the
 * quoted string early.
 */
function literalSubstring(filter: string | undefined): string {
  const value = filter?.trim().slice(0, 200) ?? '';
  if (value.length === 0) return '';
  return `"${escapeQuoted(value)}"`;
}

function escapeQuoted(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * JSON lines from VictoriaLogs → chronological lines.
 *
 * Stream labels arrive either as top-level fields or inside the `_stream` JSON string, depending
 * on the store's query options; both shapes are read, and malformed lines are skipped rather than
 * guessed at. Every message is masked before it leaves the process.
 */
export function parseVictoriaLogsLines(body: string): InstanceLogLine[] {
  const entries: InstanceLogLine[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const text = raw.trim();
    if (text.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
    const row = parsed as Record<string, unknown>;

    const ts = timestampOf(row._time);
    if (ts === null) continue;
    const labels = streamLabelsOf(row._stream);
    const kind = labelString(row, labels, 'stream');
    entries.push({
      ts,
      line: maskText(messageOf(row)),
      // The collector writes the Docker stream as a label; guessing from the line's text would
      // mislabel every message that merely mentions "stderr".
      stream: kind === 'stderr' ? 'stderr' : 'stdout',
      container: labelString(row, labels, 'container'),
    });
  }
  return entries.sort((left, right) => left.ts.localeCompare(right.ts));
}

const MISSING_MESSAGE_PLACEHOLDER = 'missing _msg field; see https://docs.victoriametrics.com/';

/**
 * A JSON log line from a product loses its text to VictoriaLogs' field extraction unless it names
 * the message `_msg`; the store then substitutes its "missing _msg field" placeholder while keeping
 * the parsed `msg`/`message` fields. Falling back to those keeps structured product logs readable
 * instead of showing the placeholder as every line.
 */
function messageOf(row: Record<string, unknown>): string {
  const raw = row._msg;
  if (typeof raw === 'string' && !raw.startsWith(MISSING_MESSAGE_PLACEHOLDER)) return raw;
  for (const key of ['msg', 'message']) {
    const candidate = row[key];
    if (typeof candidate === 'string' && candidate.length > 0) return candidate;
  }
  return typeof raw === 'string' ? raw : '';
}

function timestampOf(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const millis = Date.parse(value);
  if (!Number.isFinite(millis)) return null;
  return new Date(millis).toISOString();
}

function streamLabelsOf(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') return parseStreamLabelString(value);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

/**
 * VictoriaLogs renders `_stream` as Prometheus-style labels: `{container="crm-web",stream="stderr"}`.
 * Log fields are normally returned at the top level too, so this is a fallback for payloads that
 * omit them there.
 */
function parseStreamLabelString(value: string): Record<string, unknown> {
  const labels: Record<string, unknown> = {};
  const pattern =
    /\s*(?:"((?:\\.|[^"\\])*)"|([A-Za-z0-9_.\-/]+))\s*=\s*"((?:\\.|[^"\\])*)"\s*(?:,|\}|$)/gy;
  let cursor = value.trim();
  if (!cursor.startsWith('{')) return labels;
  cursor = cursor.slice(1);
  let match: RegExpExecArray | null;
  while (cursor.length > 0 && (match = pattern.exec(cursor)) !== null) {
    const key = match[1] !== undefined ? unescapeQuoted(match[1]) : (match[2] as string);
    labels[key] = unescapeQuoted(match[3] as string);
    if (cursor[match.index + match[0].length - 1] === '}') break;
    if (pattern.lastIndex >= cursor.length) break;
  }
  return labels;
}

function unescapeQuoted(value: string): string {
  return value.replace(/\\(["\\])/g, '$1');
}

function labelString(
  row: Record<string, unknown>,
  labels: Record<string, unknown>,
  key: string,
): string | null {
  const top = row[key];
  if (typeof top === 'string' && top.length > 0) return top;
  const nested = labels[key];
  return typeof nested === 'string' && nested.length > 0 ? nested : null;
}
