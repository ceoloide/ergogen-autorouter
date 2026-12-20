import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/index.js';

describe('ergogen-autorouter scaffold', () => {
  it('exports package version', () => {
    expect(VERSION).toBe('0.1.0');
  });
});
