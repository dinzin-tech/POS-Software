'use client';

import { useMemo } from 'react';
import Image from 'next/image';
import { Plus, Sparkles } from 'lucide-react';
import { MenuItem } from '@/types';
import { useCartStore } from '@/store/useCartStore';
import { useLiveMenu } from '@/lib/useLiveMenu';
import { getRecommendedItems } from '@/lib/recommendations';
import DishPlaceholder from '@/components/ui/DishPlaceholder';

export default function RecommendationsRow() {
  const cartItems = useCartStore((state) => state.items);
  const addItem = useCartStore((state) => state.addItem);
  const { items: allMenuItems } = useLiveMenu();

  const cartItemIds = useMemo(() => cartItems.map((ci) => ci.item.id), [cartItems]);

  const recommendations = useMemo(() => {
    return getRecommendedItems(cartItemIds, allMenuItems, 5);
  }, [cartItemIds, allMenuItems]);

  if (recommendations.length === 0) return null;

  return (
    <div className="space-y-2 pt-2 border-t border-[var(--ks-gold-hairline)]/60">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-mono font-bold uppercase tracking-wider text-[var(--ks-champagne)] flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-[var(--ks-kinpaku)]" />
          <span>Recommended Add-ons & Pairings</span>
        </h4>
        <span className="text-[10px] text-[var(--ks-kinpaku)] font-mono">Popular with order</span>
      </div>

      <div className="flex gap-2.5 overflow-x-auto pb-2 pt-1 no-scrollbar -mx-1 px-1">
        {recommendations.map((item) => (
          <div
            key={item.id}
            className="flex-shrink-0 w-36 sm:w-40 rounded-[6px] bg-[var(--ks-lacquer-deep)] border border-[var(--ks-gold-hairline)] p-2 flex flex-col justify-between hover:border-[var(--ks-gold-hairline-strong)] transition-all shadow-sm"
          >
            <div className="space-y-1.5">
              <div className="relative w-full h-20 rounded-[4px] overflow-hidden bg-[var(--ks-raised-lacquer)] border border-[var(--ks-gold-hairline)]/40">
                {item.image && item.image.trim() !== '' ? (
                  <Image
                    src={item.image}
                    alt={item.name}
                    fill
                    sizes="160px"
                    className="object-cover"
                  />
                ) : (
                  <DishPlaceholder
                    name={item.name}
                    category={item.category}
                    isVeg={item.isVeg}
                  />
                )}
                {item.isVeg ? (
                  <span className="absolute top-1 left-1 w-3 h-3 rounded-[2px] border border-emerald-500 bg-[var(--ks-lacquer-deep)]/90 flex items-center justify-center">
                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                  </span>
                ) : (
                  <span className="absolute top-1 left-1 w-3 h-3 rounded-[2px] border border-red-600 bg-[var(--ks-lacquer-deep)]/90 flex items-center justify-center">
                    <span className="w-0 h-0 border-l-[2.5px] border-l-transparent border-r-[2.5px] border-r-transparent border-b-[4px] border-b-red-600" />
                  </span>
                )}
              </div>

              <div>
                <h5 className="text-[11px] font-semibold text-[var(--ks-champagne)] line-clamp-1 font-title leading-tight">
                  {item.name}
                </h5>
                <p className="text-[10px] text-[var(--ks-text-muted)] font-mono">
                  {item.categoryName || item.category}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-between gap-1 mt-2 pt-1.5 border-t border-[var(--ks-gold-hairline)]/40 font-mono">
              <span className="text-xs font-bold text-[var(--ks-kinpaku)]">
                ₹{item.price}
              </span>
              <button
                type="button"
                onClick={() => addItem(item, 1, '', false)}
                className="px-2 py-1 rounded-[3px] bg-[var(--ks-kinpaku)] text-[var(--ks-dark-ink)] hover:bg-[#ecd078] text-[10px] font-bold uppercase tracking-wider flex items-center gap-0.5 transition-colors shadow-xs"
                title={`Add ${item.name} to order`}
              >
                <Plus className="w-3 h-3" />
                <span>Add</span>
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
