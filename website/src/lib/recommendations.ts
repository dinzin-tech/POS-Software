import { MenuItem } from '@/types';

/**
 * Smart recommendation engine inspired by POS Add-Ons & Pairings.
 * When customers select main items (Burgers, Buckets, Rice Bowls, Combos),
 * it recommends popular pairings like Coolers/Mojitos, Dips, Loaded Fries, Choco Lava, etc.
 */
export function getRecommendedItems(
  cartItemIds: string[],
  allItems: MenuItem[],
  limit = 4
): MenuItem[] {
  if (!allItems || allItems.length === 0) return [];

  const cartSet = new Set(cartItemIds.map((id) => id.toLowerCase()));

  // Available items in stock that are not currently in the cart
  const availableItems = allItems.filter(
    (item) => !cartSet.has(item.id.toLowerCase()) && item.stockStatus !== 'out_of_stock'
  );

  if (availableItems.length === 0) return [];

  // Preferred add-on and pairing categories: snacks, beverages, desserts
  const snacksAndSides = availableItems.filter((i) => i.category === 'snacks');
  const drinks = availableItems.filter((i) => i.category === 'beverages');
  const treats = availableItems.filter((i) => i.category === 'desserts');

  // Priority curation for add-ons / upsells
  const curatedOrder: MenuItem[] = [];

  // 1. Refreshing beverage / shake
  const bestDrink = drinks.find((d) => d.isBestseller) || drinks[0];
  if (bestDrink) curatedOrder.push(bestDrink);

  // 2. Hot crispy snack / fries / cheese shots
  const bestSnack = snacksAndSides.find((s) => s.id.includes('fries') || s.id.includes('popcorn') || s.isBestseller) || snacksAndSides[0];
  if (bestSnack && !curatedOrder.some((c) => c.id === bestSnack.id)) {
    curatedOrder.push(bestSnack);
  }

  // 3. Dessert / treat (Choco lava or Brownie)
  const bestTreat = treats.find((t) => t.id.includes('choco-lava') || t.isBestseller) || treats[0];
  if (bestTreat && !curatedOrder.some((c) => c.id === bestTreat.id)) {
    curatedOrder.push(bestTreat);
  }

  // 4. Another snack or beverage to fill the limit
  for (const item of [...snacksAndSides, ...drinks, ...availableItems]) {
    if (curatedOrder.length >= limit) break;
    if (!curatedOrder.some((c) => c.id === item.id)) {
      curatedOrder.push(item);
    }
  }

  return curatedOrder.slice(0, limit);
}
