import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contrast, findIssues, moneyIn, type Drawn, type Rect } from '../web/src/design/checks.ts';

const product = { name: 'Boom Speaker X2', price: '1299.00', compareAtPrice: '1599.00', offer: 'Save R300', description: '20 W', category: 'Audio' };
const text = (id: string, t: string, y: number, o = {}) => ({ id, type: 'text' as const, name: id, text: t, x: 100, y, width: 400, height: 80, fontSize: 60, fill: '#FFFFFF', ...o });
const issues = (layers: any[], o: Partial<Drawn> = {}, back = [0, 0, 0]) => findIssues({
  width: 1080, height: 1080, layers, rects: new Map(layers.map((l) => [l.id, { x: l.x, y: l.y, width: l.width, height: l.height } as Rect])), split: new Set(),
  behind: new Map(layers.map((l) => [l.id, Array.from({ length: 10 }, () => back)])), products: [], product, currency: 'ZAR', ...o }).map((i) => i.message);

test('amounts are read in every common way of writing them', () => {
  for (const [t, v] of [['R1,299.00', 1299], ['ZAR 1 299,00', 1299], ['R 1\u00a0299', 1299], ['now R1299!', 1299], ['1.299,50 ZAR', 1299.5], ['R2 000 55" TV', 2000]] as const) assert.deepEqual(moneyIn(t, 'ZAR').map((m) => m.value), [v], t);
  assert.deepEqual(moneyIn('Model FR500, 24 hours', 'ZAR'), []);
  assert.deepEqual(moneyIn('$1,299 or US$ 5', 'USD').map((m) => m.value).slice(0, 1), [1299]);
  assert.ok(Math.abs(contrast([0, 0, 0], [255, 255, 255]) - 21) < 0.01);
});

test('a correct poster has no findings; wrong prices, discounts and names are found', () => {
  const ok = [text('a', 'Boom Speaker X2', 100), text('b', 'R1,299.00', 300), text('c', 'was ZAR 1,599.00', 500), text('d', 'Save R300 · 18% off', 700)];
  assert.deepEqual(issues(ok), []);
  assert.match(issues([text('a', 'Only R1,399', 100)])[0], /“R1,399” is not a price/);
  assert.match(issues([text('a', '50% off today', 100)])[0], /“50% off” does not match/);
  assert.deepEqual(issues([text('a', '100% wireless', 100)]), []);
  assert.match(issues([text('a', 'Boom Speeker X2', 100)])[0], /misspelling/);
  assert.match(issues([{ id: 'p', type: 'badge', x: 100, y: 100, width: 200, height: 200, fill: '#FFC400', textColor: '#111111', main: '99.99' }])[0], /99\.99/);
  assert.deepEqual(issues([text('a', 'Only R1,399', 100)], { product: null }), []);
});

test('text off the poster, overlapping, broken or hard to read is found', () => {
  assert.match(issues([text('a', 'Hello', 1040)])[0], /runs off/);
  assert.match(issues([text('a', 'Hello', 100), text('b', 'World', 120)])[0], /overlap/);
  assert.match(issues([text('a', 'Hello', 100)], { split: new Set(['a']) })[0], /cut over two lines/);
  assert.match(issues([text('a', 'Hello', 100)], {}, [240, 240, 240])[0], /hard to read/);
  assert.deepEqual(issues([text('a', 'Hello', 100, { strokeColor: '#111111', strokeWidth: 4 })], {}, [240, 240, 240]), []);
  assert.match(issues([{ id: 'p', type: 'badge', x: 100, y: 100, width: 200, height: 200, fill: '#FFC400', textColor: '#FFFFFF', main: 'NEW' }])[0], /hard to read/);
});

test('a covered or cropped product is found; see-through shading is not', () => {
  const rect = { x: 100, y: 400, width: 400, height: 400 }, box = { id: 's', type: 'shape', x: 100, y: 400, width: 400, height: 200, fill: '#FF0000' };
  assert.match(issues([box], { products: [{ rect, above: ['s'] }] })[0], /cover 50% of the product/);
  assert.deepEqual(issues([box], { products: [{ rect, above: [] }] }), []);
  assert.deepEqual(issues([{ ...box, fill2: 'transparent' }], { products: [{ rect, above: ['s'] }] }), []);
  assert.match(issues([], { products: [{ rect: { ...rect, y: 880 }, above: [] }] })[0], /50%\) is outside/);
});
