import { describe, expect, it } from 'vitest';
import {
  buildVictoriaLogsQuery,
  parseVictoriaLogsLines,
} from '../../../../src/modules/m21-observability/observability.logstore';

const INSTANCE_ID = '11111111-1111-4111-8111-111111111111';
const NOW = Date.parse('2026-01-01T12:00:00Z');

describe('buildVictoriaLogsQuery', () => {
  it('selects one validated instance for the requested window and cap', () => {
    const params = buildVictoriaLogsQuery({
      instanceId: INSTANCE_ID,
      sinceMinutes: 15,
      limit: 100,
      now: NOW,
    });

    expect(params.get('query')).toBe(
      `{instance="${INSTANCE_ID}"} | sort by (_time) desc | limit 100`,
    );
    expect(params.get('start')).toBe('2026-01-01T11:45:00.000Z');
    expect(params.get('end')).toBe('2026-01-01T12:00:00.000Z');
  });

  it('adds a quoted literal substring filter with quotes and backslashes escaped', () => {
    const params = buildVictoriaLogsQuery({
      instanceId: INSTANCE_ID,
      sinceMinutes: 15,
      limit: 10,
      filter: ' err"or \\ path ',
      now: NOW,
    });

    expect(params.get('query')).toBe(
      `{instance="${INSTANCE_ID}"} *"err\\"or \\\\ path"* | sort by (_time) desc | limit 10`,
    );
  });

  it('caps an overlong filter and ignores a blank one', () => {
    const long = buildVictoriaLogsQuery({
      instanceId: INSTANCE_ID,
      sinceMinutes: 15,
      limit: 10,
      filter: 'x'.repeat(250),
      now: NOW,
    });
    expect(long.get('query')).toContain(`*"${'x'.repeat(200)}"*`);

    const blank = buildVictoriaLogsQuery({
      instanceId: INSTANCE_ID,
      sinceMinutes: 15,
      limit: 10,
      filter: '   ',
      now: NOW,
    });
    expect(blank.get('query')).not.toContain('*"');
  });
});

describe('parseVictoriaLogsLines', () => {
  it('reads top-level fields, masks messages and sorts chronologically', () => {
    const body = [
      JSON.stringify({
        _msg: 'second token=secret-token',
        _time: '2026-01-01T00:00:02Z',
        _stream: `{instance="${INSTANCE_ID}",container="crm-web",stream="stderr"}`,
        container: 'crm-web',
        stream: 'stderr',
      }),
      JSON.stringify({
        _msg: 'first',
        _time: '2026-01-01T00:00:01Z',
        _stream: '{container="crm-web",stream="stdout"}',
      }),
    ].join('\r\n');

    const lines = parseVictoriaLogsLines(body);

    expect(lines.map((line) => line.line)).toEqual(['first', 'second token=********']);
    expect(lines[0]).toMatchObject({
      ts: '2026-01-01T00:00:01.000Z',
      stream: 'stdout',
      container: 'crm-web',
    });
    expect(lines[1]).toMatchObject({
      ts: '2026-01-01T00:00:02.000Z',
      stream: 'stderr',
      container: 'crm-web',
    });
  });

  it('prefers top-level labels over _stream and reads JSON-object _stream payloads', () => {
    const body = [
      JSON.stringify({
        _msg: 'top level wins',
        _time: '2026-01-01T00:00:01Z',
        _stream: '{container="nested",stream="stdout"}',
        container: 'top',
        stream: 'stderr',
      }),
      JSON.stringify({
        _msg: 'object stream',
        _time: '2026-01-01T00:00:02Z',
        _stream: { container: 'object-container', stream: 'stderr' },
      }),
    ].join('\n');

    const lines = parseVictoriaLogsLines(body);

    expect(lines[0]).toMatchObject({ stream: 'stderr', container: 'top' });
    expect(lines[1]).toMatchObject({ stream: 'stderr', container: 'object-container' });
  });

  it('parses quoted label keys and escaped label values', () => {
    const body = JSON.stringify({
      _msg: 'quoted',
      _time: '2026-01-01T00:00:01Z',
      _stream: '{"stream" = "stderr", container="a\\"b\\\\c", broken}',
    });

    const lines = parseVictoriaLogsLines(body);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ stream: 'stderr', container: 'a"b\\c' });
  });

  it('reads the parsed msg field when VictoriaLogs reports a missing _msg placeholder', () => {
    const placeholder =
      'missing _msg field; see https://docs.victoriametrics.com/victorialogs/keyconcepts/#message-field';
    const body = [
      JSON.stringify({
        _msg: placeholder,
        _time: '2026-01-01T00:00:01Z',
        msg: 'request token=secret-token',
        level: 'info',
      }),
      JSON.stringify({
        _msg: placeholder,
        _time: '2026-01-01T00:00:02Z',
        message: 'message field fallback',
      }),
      JSON.stringify({
        _msg: 'explicit message',
        _time: '2026-01-01T00:00:03Z',
        msg: 'ignored',
      }),
    ].join('\n');

    const lines = parseVictoriaLogsLines(body);

    expect(lines.map((line) => line.line)).toEqual([
      'request token=********',
      'message field fallback',
      'explicit message',
    ]);
  });

  it('skips malformed lines instead of guessing at them', () => {
    const body = [
      '',
      '   ',
      '{not json',
      '[1,2,3]',
      'null',
      '"text"',
      JSON.stringify({ _msg: 'no time' }),
      JSON.stringify({ _msg: 'bad time', _time: 'not-a-date' }),
      JSON.stringify({ _msg: 42, _time: '2026-01-01T00:00:01Z', _stream: 'not-labels' }),
      JSON.stringify({ _msg: 'kept', _time: '2026-01-01T00:00:02Z', _stream: '{unterminated' }),
    ].join('\n');

    const lines = parseVictoriaLogsLines(body);

    expect(lines).toEqual([
      { ts: '2026-01-01T00:00:01.000Z', line: '', stream: 'stdout', container: null },
      { ts: '2026-01-01T00:00:02.000Z', line: 'kept', stream: 'stdout', container: null },
    ]);
  });
});
