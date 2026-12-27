import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

// The layout engine is browser code (.tsx imports), so it is loaded through Vite.
test('layouts keep their copy on the poster; on an AI photo scene nothing covers the product and copy is light', async () => {
  const vite = await createServer({ configFile: false, logLevel: 'error', appType: 'custom', server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true } });
  try {
    const { LAYOUTS, buildConcept, buildScene, productSlot } = await vite.ssrLoadModule('/web/src/design/layouts.ts');
    const business = { name: 'Shop', currency: 'ZAR', logoAssetId: null, phone: '', brand: { colors: [] }, adPreferences: {} };
    const product = { name: 'Smart Speaker', price: '1299.00', compareAtPrice: '1599.00', offer: 'Save R300', description: '', category: '', imageAssetId: 'photo' };
    for (const { id } of LAYOUTS) for (const [W, H] of [[1080, 1080], [1080, 1350], [1080, 1920], [1200, 628], [1920, 1080], [1920, 700]]) {
      const at = `${id} ${W}x${H}`;
      const concept = { name: 'x', rationale: '', layout: id, background: 'rays', headline: 'Sound that fills rooms', subheadline: 'Rich audio for every home', offer: 'Save R300', cta: 'Shop now', primary: '#FFD400', accent: '#E30613', badge: 'none', uppercase: false, features: [] };
      for (const badge of ['burst', 'circle', 'rounded', 'ribbon']) for (const headline of [concept.headline, 'The best smart speaker for every room in your home']) {
        const plain = buildConcept({ width: W, height: H, business, product, concept: { ...concept, badge, headline }, productAssetId: 'cut' });
        for (const l of plain.layers.filter((l: any) => l.type === 'text' || l.type === 'badge' || l.name === 'Button'))
          assert.ok(l.x >= -1 && l.y >= -1 && l.x + l.width <= W + 1 && l.y + l.height <= H + 1, `${at} ${badge}: "${l.name}" runs off the poster (${[l.x, l.y, l.x + l.width, l.y + l.height].map(Math.round)})`);
      }
      // a direction shows the exact product name even when the headline does not say it
      for (const light of [true, false]) {
        const d = buildScene({ width: W, height: H, business, product, concept: { ...concept, direction: 'minimalist' }, productAssetId: 'cut' }, { id: 'bg', withProduct: true, light });
        if (['minimal', 'bold', 'editorial'].includes(id)) assert.ok(d.layers.some((l: any) => l.name === 'Product name' && l.text === 'Smart Speaker' && l.y >= 0 && l.y + l.height <= H), `${at}: product name`);
        if (id === 'minimal') assert.equal(d.layers.find((l: any) => l.name === 'Headline').fill, light ? '#151515' : '#FFFFFF');
      }
      const input = { width: W, height: H, business, product, concept, productAssetId: 'cut' };
      const s = productSlot(input);
      assert.ok(s && s.left >= 0 && s.top >= 0 && s.left + s.width <= 1.0001 && s.top + s.height <= 1.0001 && s.width > 0.05 && s.height > 0.05, `${at} ${JSON.stringify(s)}`);
      const doc = buildScene(input, { id: 'bg', withProduct: true });
      assert.equal(doc.background.assetId, 'bg');
      assert.ok(!doc.layers.some((l: any) => l.type === 'image'), `${at}: the product is not pasted twice`);
      const solid = doc.layers.filter((l: any) => l.type === 'shape' && (l.opacity ?? 1) > 0.9 && l.fill2 !== 'transparent' && l.fill !== 'transparent');
      const p = { x: s.left * W, y: s.top * H, w: s.width * W, h: s.height * H };
      for (const l of solid) {
        const ox = Math.min(l.x + l.width, p.x + p.w) - Math.max(l.x, p.x), oy = Math.min(l.y + l.height, p.y + p.h) - Math.max(l.y, p.y);
        assert.ok(ox <= 0 || oy <= 0 || (ox * oy) / (p.w * p.h) < 0.1, `${at}: "${l.name}" covers the product`);
      }
      const under = (t: any) => solid.some((l: any) => t.x >= l.x - 1 && t.y >= l.y - 1 && t.y + t.height <= l.y + l.height + 1);
      for (const t of doc.layers.filter((l: any) => l.type === 'text' && !under(l))) assert.ok(!/^#[0-7]/.test(t.fill), `${at}: dark "${t.name}" ${t.fill} on the photo`);
      assert.ok(buildScene(input, { id: 'bg', withProduct: false }).layers.some((l: any) => l.assetId === 'cut'), `${at}: photo kept when the scene has no product`);
    }
  } finally { await vite.close(); }
});
