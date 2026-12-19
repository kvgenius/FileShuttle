import { describe, expect, it } from 'vitest';
import { moveToPosition, stepPositionError } from './stepPosition';

describe('moveToPosition', () => {
  const steps = ['a', 'b', 'c', 'd', 'e'];

  it('moves a step later, shifting the ones in between up', () => {
    expect(moveToPosition(steps, 0, 4)).toEqual(['b', 'c', 'd', 'a', 'e']);
  });

  it('moves a step earlier, shifting the ones in between down', () => {
    expect(moveToPosition(steps, 4, 2)).toEqual(['a', 'e', 'b', 'c', 'd']);
  });

  it('handles the first and last positions and staying put', () => {
    expect(moveToPosition(steps, 2, 1)).toEqual(['c', 'a', 'b', 'd', 'e']);
    expect(moveToPosition(steps, 2, 5)).toEqual(['a', 'b', 'd', 'e', 'c']);
    expect(moveToPosition(steps, 2, 3)).toEqual(steps);
  });

  it('accepts a typed number as text and leaves the input alone', () => {
    expect(moveToPosition(steps, 1, ' 3 ')).toEqual(['a', 'c', 'b', 'd', 'e']);
    expect(steps).toEqual(['a', 'b', 'c', 'd', 'e']);
  });

  it('rejects positions outside 1..count with a clear message', () => {
    for (const bad of [0, -1, 6, 2.5, NaN, '', 'two', null, undefined]) {
      expect(() => moveToPosition(steps, 0, bad), String(bad)).toThrow('Enter a step number from 1 to 5.');
    }
  });

  it('rejects a step index that is not in the list', () => {
    expect(() => moveToPosition(steps, 5, 1)).toThrow(/not in this job/);
    expect(() => moveToPosition(steps, -1, 1)).toThrow(/not in this job/);
  });
});

describe('stepPositionError', () => {
  it('is null for every valid position', () => {
    for (let p = 1; p <= 3; p += 1) expect(stepPositionError(p, 3)).toBeNull();
  });

  it('explains a one-step job', () => {
    expect(stepPositionError(2, 1)).toMatch(/only one step/);
  });
});
