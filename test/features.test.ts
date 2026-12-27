import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FEATURE_ICONS, parseFeatures } from '../shared/features.ts';
import { ICONS } from '../server/designs.ts';
import { LAYOUT_IDS, sanitizeConcepts } from '../server/creative.ts';

test('parseFeatures reads "Title - detail" lines and picks a matching icon; a plain sentence is not a list', () => {
  const f = parseFeatures('Easy to fly - Beginner friendly\nDurable design: Built to last\n• 360° stunts – Awesome flips\nBright LED\n2.4GHz - Strong signal\nRechargeable - Longer playtime\n6-axis gyro - Stable & smooth\nExtra - dropped');
  assert.equal(f.length, 7);
  assert.deepEqual(f[0], { icon: 'smile', title: 'Easy to fly', sub: 'Beginner friendly' });
  assert.deepEqual(f[1], { icon: 'shield', title: 'Durable design', sub: 'Built to last' });
  assert.deepEqual(f.slice(2).map((x) => x.icon), ['rotate', 'sun', 'wifi', 'battery', 'zap']);
  assert.equal(f[3].sub, '');
  assert.equal(f[6].title, '6-axis gyro'); // a hyphen inside a word is not a separator
  assert.deepEqual(parseFeatures('A fun remote control plane for kids and adults.'), []);
  assert.deepEqual(parseFeatures(null), []);
});

test('feature icons exist in the editor and the design schema; promo is a layout the web engine knows', () => {
  const web = readFileSync(new URL('../web/src/design/icons.ts', import.meta.url), 'utf8');
  for (const i of FEATURE_ICONS) {
    assert.ok((ICONS as readonly string[]).includes(i), `server schema lacks ${i}`);
    assert.match(web, new RegExp(`\\b${i}: \\{`), `editor lacks ${i}`);
  }
  const layouts = readFileSync(new URL('../web/src/design/layouts.ts', import.meta.url), 'utf8');
  for (const id of LAYOUT_IDS) assert.match(layouts, new RegExp(`id: '${id}'`));
});

test('sanitizeConcepts keeps clean features from the model and defaults to the promo layout', () => {
  const [c] = sanitizeConcepts({ concepts: [{ headline: 'LH-X90', layout: 'nope', features: [
    { icon: 'shield', title: 'Durable design', sub: 'Built to last' },
    { icon: 'bogus', title: 'Rechargeable battery', sub: 'x'.repeat(50) },
    { icon: 'star', title: '', sub: 'no title' }, 'junk',
  ] }] }, ['#112233', '#EE0000'], 1);
  assert.equal(c.layout, 'promo');
  assert.deepEqual(c.features, [
    { icon: 'shield', title: 'Durable design', sub: 'Built to last' },
    { icon: 'battery', title: 'Rechargeable battery', sub: 'x'.repeat(32) },
  ]);
  assert.deepEqual(sanitizeConcepts({ concepts: [{ headline: 'A' }] }, [], 1)[0].features, []);
});
