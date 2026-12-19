/**
 * Writes the release body for one version, when `CHANGELOG.md` has a section for it.
 *
 * The changelog is the human document: `scripts/bump-version.mjs` turns `## [Unreleased]` into
 * `## [X.Y.Z] - <date>` behind review, and the release publishes that section instead of a list of
 * commits. When there is no section — the first release, or a tag cut before the `release-prepare`
 * pull request merged — nothing is written and the caller keeps `gh release create --generate-notes`.
 *
 *   node scripts/release-notes.mjs 1.2.3 [--no-footer]
 *
 * Both outcomes exit 0: "no section for this version" is a documented release path, not a failure.
 * With `GITHUB_OUTPUT` set the resolved source is appended there as `source=changelog|commits`.
 * Only Node built-ins are used — the release jobs run this before anything is installed.
 *
 * A published section is followed by a generated footer: download verification, the container images
 * that release pushed, the licence and the full-changelog link. Those are facts the pipeline already
 * owns — the checksums it wrote, the image references the release job published, the identifier in
 * `package.json` that `check:license` gates, and the tag the release is cut from — so restating them in
 * every section would be a copy that can disagree. Nothing else is generated: the summary, the
 * migration steps and the limits of the release are judgement and stay authored in `CHANGELOG.md`.
 * `--no-footer` publishes the section exactly as written.
 *
 * The same run writes `release/README.md`, the note uploaded beside the archives. It is a second
 * rendering of the same facts rather than a second document: the release body is what a reader sees
 * when they open the page, and the README is what travels with a copy of the assets. Instructions that
 * belong to a host live in `docs/operations/production.md` and are linked, never restated — that is
 * the one copy that can be kept true.
 *
 * Deliberately absent: a version/date line (the release page states both, and a retried run would
 * contradict the timestamp it shows) and an asset table (GitHub renders that from the uploaded files).
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

/**
 * SemVer core plus a pre-release: the only shape a release tag takes. Splitting rather than matching
 * keeps `security/detect-unsafe-regex` satisfied without an exception — it cannot tell this bounded
 * shape from a backtracking one, and a structural check needs no rule disabled.
 */
function isVersion(value) {
  const dash = value.indexOf('-');
  const core = dash === -1 ? value : value.slice(0, dash);
  const pre = dash === -1 ? '' : value.slice(dash + 1);
  const parts = core.split('.');

  return (
    parts.length === 3 &&
    parts.every((part) => /^\d+$/.test(part)) &&
    (dash === -1 || /^[0-9A-Za-z.-]+$/.test(pre))
  );
}

/** The file `gh release create --notes-file` reads, and the one this script owns. */
const BODY = 'release-notes.md';

/**
 * The note uploaded beside the archives. `release/` is the directory `gh release create` globs, so a
 * file written here is an asset of the release the body describes.
 */
const ASSET_README = 'release/README.md';

/**
 * `## 1.2.3` must not match `## 1.2.30`, so the character after the version has to bound it.
 * Headings written without brackets are accepted because `CHANGELOG.md` declares Keep a Changelog
 * while `bump-version.mjs` writes the bracketed form; reading both keeps a hand-written section
 * publishable.
 */
function isBracketed(line, version) {
  return line.startsWith(`## [${version}]`);
}

function isPlain(line, version) {
  const prefix = `## ${version}`;
  if (!line.startsWith(prefix)) return false;
  const next = line.charAt(prefix.length);
  return next === '' || next === ' ' || next === '-';
}

/** A reference definition such as `[1.2.3]: https://…/tag/v1.2.3`, which ends the last section. */
const LINK_DEFINITION = /^\[[^\]]+\]:\s/;

/**
 * The section body: everything under the heading up to the next `## ` heading or the link
 * definitions at the foot of the file, or `null` when no heading matches. Blank lines at either edge
 * are dropped so the published body does not open with four empty lines.
 */
function findSection(changelog, version) {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => isBracketed(line, version) || isPlain(line, version));
  if (start === -1) return null;

  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('## ') || LINK_DEFINITION.test(line));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n').trim();
}

/** The GitHub slug the links are built from. Absent on a developer checkout. */
function repositorySlug() {
  return (process.env.GITHUB_REPOSITORY ?? '').trim();
}

/**
 * The tag this release follows, for the compare link. `--exclude` because the tag being released may
 * already be fetched when this runs (a retried run does exactly that), and `--match` so a tag that is
 * not a version is never offered as a release boundary. An empty string means "no previous tag": the
 * first release, or a checkout with no tags — both are answered without inventing one.
 */
function previousTag(version) {
  try {
    return execFileSync(
      'git',
      ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', `--exclude=v${version}`, 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
  } catch {
    return '';
  }
}

/** The identifier from the root manifest — the value `pnpm check:license` is the gate for. */
function licenceIdentifier(root) {
  try {
    return JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')).license ?? '';
  } catch {
    return '';
  }
}

/**
 * The container images the release job published, from the one value that decides their references:
 * the release version and the repository slug. A pre-release is named as such, because `latest` and
 * the minor line are deliberately not moved by one (`release.yml` disables both) and a note that
 * promised them would be wrong about the registry.
 *
 * The digests are not printed: they are decided at build time, after this runs, and a placeholder here
 * would be a number a reader might try to pull. The run summary carries the real one.
 */
function renderImages(version, repository) {
  const core = version.split('-')[0];
  const prerelease = version.includes('-');
  const [major, minor] = core.split('.');
  const tags = prerelease
    ? `\`${version}\` only — a pre-release never moves \`latest\` or \`${major}.${minor}\``
    : `\`${version}\`, \`${major}.${minor}\` and \`latest\``;

  return [
    `Two images, under \`ghcr.io/${repository}\`: \`seamnex-api\` and \`seamnex-web\`, for \`linux/amd64\` and`,
    '`linux/arm64`.',
    `Tags: ${tags}.`,
    'Deploy by digest — the run that built them printed it, and a tag can move where a digest cannot.',
    'The API image is host-independent; the web image carries the portal URL it was built with.',
    'Installing or upgrading from one is the',
    `[production runbook](https://github.com/${repository}/blob/v${version}/docs/operations/production.md)`,
    '— a pull on its own does not apply migrations.',
  ].join('\n');
}

/**
 * The footer, in the order a reader needs it: how to check what they downloaded, what else the release
 * published, what they may do with it, and where the rest of the changes are. A section is omitted when
 * its input is unknown, so this never prints a link it cannot substantiate — a checkout without
 * `GITHUB_REPOSITORY` publishes verification and licence, and no image reference.
 */
function renderFooter({ root, version }) {
  const sections = [];
  const repository = repositorySlug();

  sections.push(
    [
      '## Verify the download',
      '',
      '```bash',
      'sha256sum --ignore-missing -c SHA256SUMS.txt',
      '```',
      '',
      'On macOS: `shasum -a 256 --ignore-missing -c SHA256SUMS.txt`. Each archive carries its bundle,',
      '`LICENSE` and `THIRD-PARTY-NOTICES.md`; an archive missing either is not a release asset —',
      'download it again.',
    ].join('\n'),
  );

  if (repository !== '') {
    sections.push(['## Container images', '', renderImages(version, repository)].join('\n'));
  }

  const licence = licenceIdentifier(root);
  if (licence !== '') {
    sections.push(
      [
        '## Licence',
        '',
        `\`${licence}\` — the full text is in \`LICENSE\` inside each archive, and the corresponding`,
        `source for this release is the tag \`v${version}\`.`,
      ].join('\n'),
    );
  }

  if (repository !== '') {
    const previous = previousTag(version);
    const url =
      previous === ''
        ? `https://github.com/${repository}/commits/v${version}`
        : `https://github.com/${repository}/compare/${previous}...v${version}`;
    sections.push(
      [
        '## Full changelog',
        '',
        previous === ''
          ? `Initial release — no previous tag to compare against. [\`v${version}\` commits](${url})`
          : `[\`${previous}...v${version}\`](${url})`,
      ].join('\n'),
    );
  }

  return sections.join('\n\n');
}

/**
 * The README uploaded beside the archives. It answers what the asset list does not: what these files
 * are, what to do with them, and where the instructions that actually change live. It repeats the
 * footer's image section on purpose — a copy of the assets does not carry the release page — and links
 * the runbook instead of copying it, because the runbook is the one copy somebody maintains.
 */
function renderAssetReadme({ root, version }) {
  const repository = repositorySlug();
  const licence = licenceIdentifier(root);
  const runbook =
    repository === ''
      ? ''
      : `[production runbook](https://github.com/${repository}/blob/v${version}/docs/operations/production.md)`;
  const sections = [];

  sections.push(
    [
      `# Seamnex ${version}`,
      '',
      'Seamnex is the self-hosted business app operations platform for small and medium-sized businesses:',
      'pinned deployment, auditable access, brokered workflows and verified recovery for open-source business apps.',
      '',
      'These are the files published with this release. They are the artefacts of the release tag, and',
      'none of them is installed by copying it into a checkout: the install is one command.',
    ].join('\n'),
  );

  sections.push(
    [
      '## What is here',
      '',
      '| File | What it is |',
      '| --- | --- |',
      `| \`seamnex-console-${version}.tar.gz\` | the operator console, a single-page application built at the site root |`,
      `| \`seamnex-portal-${version}.tar.gz\` | the Seamnex portal, a single-page application built at the site root |`,
      '| `SHA256SUMS.txt` | a digest for each archive |',
      '',
      'Each archive carries `dist/`, `LICENSE` and `THIRD-PARTY-NOTICES.md`. They are static files: they',
      'need an HTTP host, and the platform API answering on the same origin. They carry no configuration —',
      'the base path and the console link to the portal are fixed when the bundle is built — so a host',
      'that serves one somewhere else rebuilds it with its own values.',
    ].join('\n'),
  );

  if (repository !== '') {
    sections.push(
      [
        '## Container images',
        '',
        renderImages(version, repository),
        '',
        'The packages are private by default: `docker pull` answers `denied` until they are made public, or',
        'until you authenticate with a token carrying `read:packages`.',
      ].join('\n'),
    );
  }

  sections.push(
    [
      '## Verify',
      '',
      '```bash',
      'sha256sum --ignore-missing -c SHA256SUMS.txt',
      '```',
      '',
      'On macOS: `shasum -a 256 --ignore-missing -c SHA256SUMS.txt`. An image reports the release it was',
      'built from at `GET /api/v1/healthz`, and carries it in the `org.opencontainers.image.version` label.',
    ].join('\n'),
  );

  sections.push(
    [
      '## Install and upgrade',
      '',
      'The install and the upgrade are one command each, documented rather than restated here:',
      runbook === '' ? '`docs/operations/production.md`.' : `${runbook}.`,
      '',
      'Pulling a newer image does not apply the schema: migrations are `pnpm db:migrate`, or the bootstrap',
      'that runs them. The `Upgrade notes` of the release state what a host must do around a version,',
      'including what a rollback cannot undo.',
    ].join('\n'),
  );

  sections.push(
    [
      '## Licence and support',
      '',
      licence === ''
        ? 'The full licence text is `LICENSE` in each archive and inside both images.'
        : `\`${licence}\` — the full licence text is \`LICENSE\` in each archive and inside both images.`,
      repository === ''
        ? 'The corresponding source for this release is the tag it is published under.'
        : `The corresponding source is the tag \`v${version}\`.`,
      ...(repository === ''
        ? []
        : [
            `Issues: https://github.com/${repository}/issues. A security report belongs in`,
            '`SECURITY.md`, not a public issue.',
          ]),
    ].join('\n'),
  );

  return `${sections.join('\n\n')}\n`;
}

/** Writes the asset README, creating `release/` when the job has not downloaded into it yet. */
function writeAssetReadme({ root, version }) {
  const target = resolve(root, ASSET_README);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, renderAssetReadme({ root, version }), 'utf8');
}

/**
 * Appending rather than writing the whole `GITHUB_OUTPUT`: the file is shared by every step in the
 * job, and truncating it would drop another step's outputs.
 */
function record(source, version) {
  if (source === 'changelog') {
    console.log(`release-notes: publishing the CHANGELOG.md section for ${version}.`);
  } else {
    console.log(
      `::notice::CHANGELOG.md has no section for ${version}; the body will be generated from commits.`,
    );
  }

  const output = process.env.GITHUB_OUTPUT ?? '';
  if (output !== '') appendFileSync(output, `source=${source}\n`, 'utf8');
}

function main() {
  const argv = process.argv.slice(2);
  const [argument, ...extra] = argv.filter((item) => !item.startsWith('--'));
  const flags = argv.filter((item) => item.startsWith('--'));
  const unknown = flags.filter((flag) => flag !== '--no-footer');
  const version = (argument ?? '').replace(/^v/, '');

  if (argument === undefined || extra.length > 0 || unknown.length > 0) {
    console.error(
      'release-notes: usage: node scripts/release-notes.mjs <version> [--no-footer]' +
        (unknown.length > 0 ? ` (unknown flag "${unknown[0]}")` : ''),
    );
    process.exitCode = 1;
    return;
  }
  if (!isVersion(version)) {
    console.error(`release-notes: "${argument}" is not a version (expected X.Y.Z or X.Y.Z-<pre>)`);
    process.exitCode = 1;
    return;
  }

  const root = resolve(process.cwd());
  const bodyPath = resolve(root, BODY);

  // A body left behind by an earlier attempt in the same checkout would be published for a version
  // it does not belong to, so the decision always starts from no file at all.
  if (existsSync(bodyPath)) rmSync(bodyPath);

  const section = existsSync(resolve(root, 'CHANGELOG.md'))
    ? findSection(readFileSync(resolve(root, 'CHANGELOG.md'), 'utf8'), version)
    : null;

  // Written on both paths: it describes the files published beside it, not the changes since the last
  // tag, so the commit-fallback release carries the same note as a changelog one.
  writeAssetReadme({ root, version });
  console.log(`release-notes: wrote ${ASSET_README} beside the archives.`);

  if (section === null || section === '') {
    record('commits', version);
    return;
  }

  // The footer is separated by a rule so a reader can see where the reviewed section ends. The blank
  // line before it is what keeps `---` a thematic break rather than a setext heading.
  const footer = flags.includes('--no-footer') ? '' : renderFooter({ root, version });
  const body = footer === '' ? section : `${section}\n\n---\n\n${footer}`;

  writeFileSync(bodyPath, `${body}\n`, 'utf8');
  console.log(
    footer === ''
      ? `release-notes: wrote the section for ${version} as written.`
      : `release-notes: wrote the section for ${version} plus the generated footer.`,
  );
  record('changelog', version);
}

main();
