import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toolViolations, assertTools } from '../src/core/guard.ts';

const T0 = [0];

test('allows T0-only gcode', () => {
  const g = 'PRINT_START TOOL=0 TOOL_TEMP=220\nT0\nSELECT_TOOL T=0\nM104 T0 S200\nM109 S220\nG1 X10 ; T1 in a comment\nM117 T1 ok';
  assert.deepEqual(toolViolations(g, T0), []);
});

test('rejects tool changes and heating of other tools', () => {
  for (const g of ['T1', 't3', 'SELECT_TOOL T=2', 'M104 T1 S200', 'M109 S200 T3', 'SET_TOOL_TEMPERATURE TOOL=2 TARGET=200']) {
    assert.equal(toolViolations(g, T0).length, 1, g);
  }
  assert.throws(() => assertTools('G28\nT2\n', T0), /line 2: T2/);
});

test('respects a widened allow list', () => {
  assert.deepEqual(toolViolations('T1\nSELECT_TOOL T=1', [0, 1]), []);
});
