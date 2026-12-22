import type { ExecResult } from './exec';
import { BUSYBOX_IMAGE } from '../docker/images.generated';

/**
 * One HTTP readiness probe, executed from a throwaway container on the instance network.
 *
 * A probe container is unavoidable: the platform never publishes a host port (the compose policy
 * forbids it), and the API process is not attached to any instance's bridge network, so an
 * in-process `fetch` cannot reach the product.
 *
 * Why a raw HTTP/1.0 request over `nc` and not `wget -S`: `wget` follows redirects, and a *relative*
 * `Location` cannot be resolved without a base URL. EspoCRM answers `302 Found` with
 * `Location: install/`, OrangeHRM with `Location: ./web/index.php/auth/login` or
 * `./installer/index.php`, so wget exits non-zero with "bad address '…'" after retrying for ~8 s.
 * The sampler's probe budget is 2 s, so that retry loop turned every reachable product into a
 * `timed out` probe before its real status line could be read.
 *
 * Busybox `nc` normally exits as soon as its stdin reaches EOF, which for a piped request is before a
 * slow frontend answers. The script therefore keeps the request pipe open through a FIFO, waits for
 * the response headers (or `nc` exiting), and terminates `nc` before reading the body. It never
 * follows the redirect and returns as soon as the headers arrive.
 *
 * The probe only needs the status line and `Location`, never the body. Any HTTP status below 500
 * proves what the probe is for: the product listens on its port and speaks HTTP. A 5xx is still a
 * failure, because that is the product answering in a broken state.
 *
 * The target never appears inside the script: `sh -c` receives the host and the port as positional
 * parameters, so a slug cannot become shell syntax.
 */

const PROBE_IMAGE = BUSYBOX_IMAGE;

const PROBE_SCRIPT = [
  'fifo=/tmp/seamnex-probe.$$.in',
  'body=/tmp/seamnex-probe.$$.out',
  'mkfifo "$fifo" || { echo "no HTTP answer"; exit 1; }',
  // Keep the FIFO open for writing so nc does not treat the request as complete and exit early.
  'exec 3<>"$fifo"',
  'printf \'GET / HTTP/1.0\\r\\nHost: %s:%s\\r\\nConnection: close\\r\\n\\r\\n\' "$1" "$2" >&3',
  ': > "$body"',
  'nc -w 4 "$1" "$2" <"$fifo" >"$body" 2>/dev/null &',
  'ncpid=$!',
  // busybox nc only leaves once its stdin closes or its read timeout fires; stop it at end of headers.
  'while kill -0 "$ncpid" 2>/dev/null; do',
  "  tr -d '\\r' <\"$body\" 2>/dev/null | grep -q '^$' && break",
  '  sleep 0.05',
  'done',
  'kill "$ncpid" 2>/dev/null',
  'wait "$ncpid" 2>/dev/null',
  'exec 3<&-',
  'rm -f "$fifo"',
  'out=$(tr -d \'\\r\' <"$body" 2>/dev/null |',
  '  awk \'NR == 1 { if ($1 !~ /^HTTP\\//) exit 1; print "HTTP " $2; next }',
  '       tolower($1) == "location:" { sub(/^[^:]*:[[:space:]]*/, ""); print "LOCATION " $0; exit }',
  '       $0 == "" { exit }\')',
  'rc=$?',
  'rm -f "$body"',
  "code=$(printf '%s\\n' \"$out\" | sed -n 's/^HTTP //p' | head -n 1)",
  'case "$rc:$code" in',
  '  0:2*|0:3*|0:4*) printf \'%s\\n\' "$out"; exit 0;;',
  'esac',
  '[ -n "$code" ] && printf \'%s\\n\' "$out" || echo "no HTTP answer"',
  'exit 1',
].join('\n');

export type HttpProbeResult = {
  readonly ok: boolean;
  /** The status line the product answered with, or an empty string when nothing answered. */
  readonly statusLine: string;
  /**
   * The `Location` a redirect points at, when that target is a product's own installer.
   *
   * `ok` still means "listens and speaks HTTP": the D07-01 render set starts Apache on purpose when
   * its first-boot install refuses, so the route has to answer. This field is what the callers use to
   * avoid calling that answer `ready` (see `installerReason`).
   */
  readonly installer: string | null;
};

/**
 * Whether a redirect target names a first-boot installer.
 *
 * Deliberately narrow: `install`, `installer` and `installation` segments, which is what OrangeHRM
 * (`/installer/index.php/welcome`), EspoCRM (`install/`) and WordPress (`/wp-admin/install.php`)
 * answer with before they are set up. A generic `setup` or `wizard` segment is left out — products
 * that ship one legitimately redirect to it after install.
 */
const INSTALLER_PATH = /(^|\/)(install|installer|installation)(\/|\.php|$)/i;

/** The installer target this `Location` names, or `null` for an ordinary redirect. */
export function installerTarget(location: string): string | null {
  if (location === '') return null;
  const path = location.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').split(/[?#]/)[0] ?? '';
  return INSTALLER_PATH.test(path) ? location : null;
}

/**
 * The reason an instance carries while its product serves its own installer.
 *
 * One wording for the deployment job, the instance state and the status sampler: three screens
 * reported `ready` for a product whose `/` was its Setup Wizard, and the sentence they lacked is the
 * one that says so.
 */
export function installerReason(installer: string): string {
  return `the product is serving its own installer at ${installer}; the installation has not been completed`;
}

export type HttpProbeInput = {
  /** `docker` CLI runner of the calling module (each module owns its client). */
  readonly runCli: (
    file: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ExecResult>;
  /** Instance network the probe container joins, e.g. `seamnex-inst-crm`. */
  readonly network: string;
  /** Host to address; the platform aliases the product service as `<slug>`. */
  readonly host: string;
  readonly port: number;
  readonly timeoutMs?: number;
};

export async function probeProductHttp(input: HttpProbeInput): Promise<HttpProbeResult> {
  try {
    const result = await input.runCli(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        input.network,
        PROBE_IMAGE,
        'sh',
        '-c',
        PROBE_SCRIPT,
        'seamnex-probe',
        input.host,
        String(input.port),
      ],
      input.timeoutMs ?? 30_000,
    );
    const lines = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    // The script prints the status line first and the redirect target second; the failure path prints
    // only the line the probe managed to produce, which may itself be `no HTTP answer`.
    const statusLine = lines.find((line) => !line.startsWith('LOCATION ')) ?? '';
    const location = lines.find((line) => line.startsWith('LOCATION '))?.slice(9) ?? '';
    return { ok: result.code === 0, statusLine, installer: installerTarget(location) };
  } catch {
    // A probe that cannot run (no docker, image missing) is a failure to answer, not a crash of the
    // caller: the deploy stage reports it, the sampler records it.
    return { ok: false, statusLine: '', installer: null };
  }
}

/** A short, human-readable outcome for a job log or a probe row. */
export function describeProbe(result: HttpProbeResult): string {
  return result.statusLine === '' ? 'no HTTP answer' : result.statusLine;
}
