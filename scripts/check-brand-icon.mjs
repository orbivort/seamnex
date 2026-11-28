/**
 * Brand-icon gate.
 *
 * The tab icon and the boot splash are inlined in each app's `index.html`, so they are the pieces of
 * brand identity that no component renders and no unit test can see. That is exactly how the console
 * came to ship a "C" chip while the portal shipped "SN": two literals, no owner, no assertion.
 *
 * Three invariants, each with a silent failure mode:
 *  - both apps declare the same tab icon and the same boot mark, byte for byte — one platform, one
 *    mark;
 *  - every inlined copy draws the path data that `BrandMark.tsx` owns — a wrong letter was
 *    invisible inside a 300-character data URI, and a stale drawing is invisible in the same way;
 *  - every colour in it resolves to a brand token — `#0f766e` sat in these files reading as "close
 *    enough" to the brand teal forever, and no diff would ever call it out.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.cwd());

const APPS = [
  { name: 'console', html: resolve(root, 'apps/console/index.html') },
  { name: 'portal', html: resolve(root, 'apps/portal/index.html') },
];

/** The owner of the drawing: the component every identity surface renders. */
const MARK_SOURCE = resolve(root, 'packages/ui/src/primitives/BrandMark.tsx');

/** The colours the mark is allowed to use: the plate and the type drawn on it. */
const MARK_TOKENS = ['--color-mark-ink-fill', '--color-ink-text'];

const problems = [];
const icons = [];
const bootMarks = [];

/** Tokens as declared, so the mark cannot invent a colour the design system does not own. */
const tokens = new Map();
const tokenCss = readFileSync(resolve(root, 'packages/ui/src/styles/tokens.css'), 'utf8');
for (const match of tokenCss.matchAll(/^\s*(--[a-z-]+):\s*(#[0-9a-fA-F]{3,8});/gm)) {
  tokens.set(match[1], match[2].toLowerCase());
}

const allowedColours = new Map();
for (const token of MARK_TOKENS) {
  const value = tokens.get(token);
  if (value === undefined) {
    problems.push(`packages/ui/src/styles/tokens.css: ${token} is not declared`);
  } else {
    allowedColours.set(value, token);
  }
}

/** The letterform and the seam thread, as `BrandMark` draws them. */
const MARK_PATHS = [...readFileSync(MARK_SOURCE, 'utf8').matchAll(/\bd="([^"]+)"/g)].map(
  (match) => match[1],
);

if (MARK_PATHS.length !== 2) {
  problems.push(
    `packages/ui/src/primitives/BrandMark.tsx: found ${MARK_PATHS.length} path data values, expected 2`,
  );
}

/**
 * One drawing, four assertions: no typeset letter, the paths the component owns, brand colours
 * only, and the plate and glyph colour actually used rather than merely permitted.
 */
function inspect(label, svg) {
  if (/<text\b/.test(svg)) {
    problems.push(`${label}: the mark is a drawing, not a letter — <text> is not allowed`);
  }

  for (const d of MARK_PATHS) {
    if (!svg.includes(d)) {
      problems.push(`${label}: does not draw the path "${d.slice(0, 28)}…" from BrandMark.tsx`);
    }
  }

  const colours = new Set((svg.match(/#[0-9a-fA-F]{6}/g) ?? []).map((c) => c.toLowerCase()));
  for (const colour of colours) {
    if (!allowedColours.has(colour)) {
      problems.push(
        `${label}: the mark uses ${colour}, which is not one of ${MARK_TOKENS.join(', ')}`,
      );
    }
  }
  for (const token of MARK_TOKENS) {
    const value = tokens.get(token);
    if (value !== undefined && !colours.has(value)) {
      problems.push(`${label}: the mark does not use ${token}, so part of the drawing is missing`);
    }
  }
}

for (const app of APPS) {
  const html = readFileSync(app.html, 'utf8');
  const links = html.match(/<link\b[^>]*\brel="icon"[^>]*>/g) ?? [];

  if (links.length !== 1) {
    problems.push(
      `apps/${app.name}/index.html: found ${links.length} rel="icon" links, expected 1`,
    );
    continue;
  }

  const href = /href="([^"]+)"/.exec(links[0])?.[1];
  if (href === undefined) {
    problems.push(`apps/${app.name}/index.html: the rel="icon" link has no href`);
    continue;
  }

  if (!href.startsWith('data:image/svg+xml,')) {
    problems.push(
      `apps/${app.name}/index.html: the icon must be an inline SVG data URI (found "${href}")`,
    );
    continue;
  }

  const svg = decodeURIComponent(href.slice('data:image/svg+xml,'.length));
  inspect(`apps/${app.name}/index.html (tab icon)`, svg);
  icons.push({ name: app.name, href });

  const boot = /<svg class="boot-mark"[\s\S]*?<\/svg>/.exec(html)?.[0];
  if (boot === undefined) {
    problems.push(`apps/${app.name}/index.html: the boot splash has no svg.boot-mark`);
  } else {
    inspect(`apps/${app.name}/index.html (boot splash)`, boot);
    bootMarks.push({ name: app.name, markup: boot });
  }
}

for (const [surface, rendered] of [
  ['tab icon', icons],
  ['boot splash', bootMarks],
]) {
  if (rendered.length !== APPS.length) continue;
  const [first, ...rest] = rendered;
  const key = surface === 'tab icon' ? 'href' : 'markup';
  for (const item of rest) {
    if (item[key] !== first[key]) {
      problems.push(
        `apps/${item.name}/index.html: the ${surface} differs from apps/${first.name}/index.html — one platform, one mark`,
      );
    }
  }
}

if (problems.length > 0) {
  console.error('The brand mark is identity: one drawing, brand tokens, in every app.');
  console.error('Found:');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error('\nSee packages/ui/src/primitives/BrandMark.tsx and the brand tier in tokens.css.');
  process.exitCode = 1;
} else {
  console.log(
    `brand icon check passed: ${icons.length} apps carry the same mark in tab icon and boot splash, drawn from BrandMark.tsx in ${MARK_TOKENS.join(', ')}`,
  );
}
