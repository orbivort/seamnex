import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MappingGuide } from '../../src/features/workflows/field-mapping/mapping-guide';

/**
 * FR-5.5 — the instruction block.
 *
 * The drawer has no wizard state; the guide reports where the draft actually is and what the next
 * move is. What it must not do is claim a step is complete when the draft does not back it, so each
 * case below turns exactly one condition on.
 */
function guide(overrides: Partial<Parameters<typeof MappingGuide>[0]> = {}) {
  return render(
    <MappingGuide hasOperation sourceCount={3} rows={0} issues={0} saved={false} {...overrides} />,
  );
}

function step(name: RegExp) {
  return screen.getByText(name).closest('li');
}

describe('MappingGuide', () => {
  it('lists every step, and marks the first unfinished one as current', () => {
    guide({ rows: 0 });

    expect(screen.getByText('2 of 5 done')).toBeDefined();
    expect(step(/Match the fields/)?.getAttribute('aria-current')).toBe('step');
    expect(step(/Choose the write operation/)?.getAttribute('aria-current')).toBeNull();
    expect(step(/Save the mapping/)?.getAttribute('aria-current')).toBeNull();
  });

  it('starts at the operation when none is bound', () => {
    guide({ hasOperation: false, sourceCount: 0, rows: 0 });

    expect(screen.getByText('0 of 5 done')).toBeDefined();
    expect(step(/Choose the write operation/)?.getAttribute('aria-current')).toBe('step');
  });

  it('flags the correction step while a row cannot be saved', () => {
    guide({ rows: 2, issues: 1 });

    expect(step(/Fix the flagged rows/)?.getAttribute('aria-current')).toBe('step');
    expect(screen.getByText('3 of 5 done')).toBeDefined();
  });

  it('moves to saving once every row is valid, and completes after a save', () => {
    const { unmount } = guide({ rows: 2, issues: 0 });
    expect(step(/Save the mapping/)?.getAttribute('aria-current')).toBe('step');
    unmount();

    guide({ rows: 2, issues: 0, saved: true });
    expect(screen.getByText('5 of 5 done')).toBeDefined();
    expect(step(/Save the mapping/)?.getAttribute('aria-current')).toBeNull();
  });

  it('explains what each step requires, not just its name', () => {
    guide();

    expect(
      screen.getByText(/Only the fields this operation declares can be written/),
    ).toBeDefined();
    expect(screen.getByText(/Red text blocks the save and names the correction/)).toBeDefined();
    expect(screen.getByText(/Saving files a new workflow version/)).toBeDefined();
  });
});
