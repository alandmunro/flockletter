import { expect, it } from 'vitest';
import { officeCardIds, officeCollections, krogerId } from '../src/shared/office-catalog.js';
import { WorkspaceGiftProvider } from '../src/server/workspace-gifts/provider.js';

it('keeps 50 unique products per office collection', () => {
  expect(Object.keys(officeCollections)).toHaveLength(10);
  for (const ids of Object.values(officeCollections)) {
    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
  }
  expect(officeCardIds.size).toBe(263);
  expect(officeCollections['Groceries & everyday essentials']).toContain(krogerId);
});

it('restricts office gifts to eligible curated products and keeps the regular catalog separate', async () => {
  const card = { id: krogerId, name: 'Kroger US', currency_codes: ['USD'], skus: [{ min: 5, max: 50 }] };
  const products = [card, ...['Virtual Visa', 'Bank transfer', 'Publix', 'Amazon'].map((name, i) =>
    ({ ...card, id: 'TEST' + i, name }))];
  const provider = new WorkspaceGiftProvider('sk_test_example', 'acct_example', 'TEST_example',
    false, 'https://example.invalid', async () => Response.json({ products }));
  expect(await provider.products(500, true)).toEqual([{ id: krogerId, name: 'King Soopers (Kroger gift card)' }]);
  expect(await provider.products(5001, true)).toEqual([]);
  expect(await provider.products(500)).toEqual([{ id: 'TEST3', name: 'Amazon' }]);
  card.currency_codes = ['CAD'];
  expect(await provider.products(500, true)).toEqual([]);
});
