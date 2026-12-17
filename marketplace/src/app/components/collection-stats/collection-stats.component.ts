import { Component, Input, signal, computed, OnChanges, SimpleChanges, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule, DecimalPipe } from '@angular/common';
import { RouterModule } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { Collection } from '@/models/data.state';
import { environment } from 'src/environments/environment';
import { supabase } from '@/services/supabase';
import { DataService } from '@/services/data.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';

import type { AttrSection } from '@/routes/collection-attributes/collection-attributes.component';

const TYPE_TRAIT_KEYS = ['type', 'phunk type', 'punk type', 'skin type', 'gender'];
// Bumped 17 to rebuild stats computed from a stale attributes file (see 6.8.7 in
// data.service fetchAttributes); 16 was Phunklloween's third batch (14 items -> 23). Visitors
// hold these stats in localStorage and the read is cache-first, so without a bump an existing
// visitor keeps the old counts no matter what ships.
//
// Note this deliberately does NOT track collection-attributes' CACHE_VERSION even though both
// read `{slug}__attr_page`: only that component writes the entry, so the mismatch means this
// panel always recomputes from the attributes file rather than trusting a cached table.
const CACHE_VERSION = 22;  // 22: 21 displaced phunks restored over 21 v67 turtles (traits changed)
const OWNER_LABEL_BY_SLUG: Record<string, string> = {
  'ethsrocks': 'EthsRocks',
  'cryptophunksv67': 'QuantumPhunks',
  'missing-phunks': 'Missing Phunk',
  'quantummissingphunksv67': 'MissingPhunks',
  'dysto-phunks': 'DystoPhunks',
  'quantumdystophunkzv67': 'DystoPhunkz',
  'phunksmas': 'Phunkmas',
};
const STATS_OVERRIDES_BY_SLUG: Record<string, { totalSupply?: number; totalSupplyDisplay?: string; uniqueTraitValues?: number; oneOfOnes?: number }> = {
  // Recounted 2026-09-26 by `recompute-v67-stats.mjs` at the repo root, after the final 1,081
  // landed and the collection reached 10,000. Trait figures come from the LIVE
  // data/cryptophunksv67_attributes.json; colour figures from decoding the 9,995 stored PNGs
  // (5 entries do not decode and are skipped, as before).
  //
  // oneOfOnes stays 676. It is NOT derived rarity — it counts tokens carrying the explicit
  // curated attribute `Special = One of One`, and exactly 676 do, all of them in the original
  // 8,919. None of the final 1,081 carry it, so completing the collection does not change it.
  // (Counting count===1 trait pairs instead gives 725, which is a different question and not
  // what this panel reports.)
  //
  // Colours are unique RGB among opaque pixels; alpha is deliberately not part of a colour's
  // identity. Counting RGBA gives 35,883 against the old literal's 34,737, RGB-opaque gives
  // 34,741 — off by 4, which the one extra image that now decodes accounts for.
  //
  // No longer '8,919 / 10,000': the collection is complete, so the display is just the total.
  //
  // Recounted 2026-11-22 after the 69 OG DystoPhunkz were written over tokens 570..9995 (each
  // carries Special = One of One, none of the 69 they replaced did): 676 -> 745 one of ones,
  // 2,013 -> 2,153 trait values, 72,598 -> 74,983 colours. Same method as above; recounting the
  // pre-swap file with it reproduces the old figures exactly.
  //
  // Recounted 2026-12-17 after the 21 non-turtle DystoPhunks the swap had displaced were written
  // back over 21 turtles (646..2240), returning v67 to 4,267 turtles: trait values (2,153) and
  // one of ones (745) unchanged, 74,983 -> 74,990 colours. Coloured pixels recounted outright:
  // the old 3,207,624 had drifted to 3,207,509 by the 115 faint-pixel image fixes.
  'cryptophunksv67': {
    totalSupply: 10000,
    totalSupplyDisplay: '10,000',
    uniqueTraitValues: 2153,
    oneOfOnes: 745,
  },
  'quantummissingphunksv67': {
    totalSupplyDisplay: '17 / 250',
    oneOfOnes: 2,
  },
  'quantumdystophunkzv67': {
    oneOfOnes: 69,
  },
  'phikings': {
    oneOfOnes: 67,
  },
  // Phunklloween is 67 handcrafted 1/1s, so every piece in it is a One of One — the same
  // shape as phikings above. Derived counting gives 71, but that counts trait VALUES used
  // exactly once, which is a different question from how many 1/1 artworks there are (the
  // cryptophunksv67 note above makes the same point: 725 vs the curated 676).
  //
  // This is the full collection, not the 23 inscribed so far, so it does not move as the
  // remaining pieces land.
  'phunklloween': {
    oneOfOnes: 67,
  },
  // 67 hand-made Christmas 1/1s; the full collection, so it doesn't move as drops land.
  'phunksmas': {
    oneOfOnes: 67,
  },
};
const EXTRA_STATS_BY_SLUG: Record<string, Array<{ label: string; display: string }>> = {
  'cryptophunksv67': [
    { label: 'Unique Colors', display: '74,990' },
    { label: 'Colored Pixels', display: '3,208,513 / 5,758,848' },
  ],
  'quantummissingphunksv67': [
    { label: 'Unique Colors', display: '93' },
    { label: 'Colored Pixels', display: '4,278 / 9,792' },
  ],
  'quantumdystophunkzv67': [
    { label: 'Unique Colors', display: '456' },
    { label: 'Colored Pixels', display: '20,507 / 39,744' },
  ],
  'missing-phunks': [
    { label: 'Unique Colors', display: '220' },
    { label: 'Colored Pixels', display: '56,712 / 144,000' },
  ],
  'dysto-phunks': [
    { label: 'Unique Colors', display: '154' },
    { label: 'Colored Pixels', display: '15,475 / 39,744' },
  ],
  'phikings': [
    { label: 'Unique Colors', display: '1,031' },
    { label: 'Colored Pixels', display: '26,779 / 38,592' },
  ],
};

function rarityTier(count: number, pct: number): string {
  if (count === 1) return 'One of One';
  if (pct <= 0.1)  return 'Mythic';
  if (pct <= 0.3)  return 'Legendary';
  if (pct <= 0.7)  return 'Epic';
  if (pct <= 2)    return 'Rare';
  if (pct <= 10)   return 'Uncommon';
  return 'Common';
}

@Component({
  standalone: true,
  imports: [CommonModule, RouterModule, DecimalPipe],
  selector: 'app-collection-stats',
  templateUrl: './collection-stats.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  styleUrls: ['./collection-stats.component.scss'],
})
export class CollectionStatsComponent implements OnChanges {
  @Input() collection!: Collection;

  typeSection   = signal<AttrSection | null>(null);
  sections      = signal<AttrSection[]>([]);
  loading       = signal(true);
  collectionSlug = signal('');
  collectionSupply = signal(0);

  readonly staticUrl = environment.staticUrl;

  constructor(
    private dataSvc: DataService,
    public preferences: PhunkPreferencesService,
  ) {}

  t(key: string): string {
    return this.preferences.t(key);
  }

  artifactTypeLabel(): string {
    return this.collectionSlug() === 'ethsrocks' ? this.t('rock') : this.t('phunk');
  }

  private readonly dynamicUniqueTraitValues = computed<number>(() =>
    (this.typeSection()?.rows.length ?? 0) +
    this.sections().reduce((s, sec) => s + sec.rows.length, 0)
  );

  private readonly dynamicOneOfOnes = computed<number>(() =>
    (this.typeSection()?.rows.filter(r => r.rarity === 'One of One').length ?? 0) +
    this.sections().reduce((s, sec) => s + sec.rows.filter(r => r.rarity === 'One of One').length, 0)
  );

  ownerLabel = computed<string>(() =>
    OWNER_LABEL_BY_SLUG[this.collectionSlug()] ?? 'Phunk'
  );

  totalSupply = computed<number>(() => {
    const override = STATS_OVERRIDES_BY_SLUG[this.collectionSlug()]?.totalSupply;
    return override ?? this.collectionSupply();
  });

  totalSupplyDisplay = computed<string>(() => {
    const override = STATS_OVERRIDES_BY_SLUG[this.collectionSlug()]?.totalSupplyDisplay;
    if (override) return override;
    return new Intl.NumberFormat('en-US').format(this.totalSupply());
  });

  uniqueTraitValues = computed<number>(() => {
    const override = STATS_OVERRIDES_BY_SLUG[this.collectionSlug()]?.uniqueTraitValues;
    return override ?? this.dynamicUniqueTraitValues();
  });

  oneOfOnes = computed<number>(() => {
    const override = STATS_OVERRIDES_BY_SLUG[this.collectionSlug()]?.oneOfOnes;
    return override ?? this.dynamicOneOfOnes();
  });

  traitTypes = computed<number>(() =>
    (this.typeSection() ? 1 : 0) + this.sections().length
  );

  extraStats = computed(() =>
    EXTRA_STATS_BY_SLUG[this.collectionSlug()] ?? []
  );

  async ngOnChanges(changes: SimpleChanges) {
    if (changes['collection']?.currentValue) {
      this.collectionSlug.set(this.collection.slug);
      this.collectionSupply.set(this.collection.supply);
      this.loading.set(true);
      try {
        await this.loadAttrs(this.collection.slug);
      } catch (err) {
        console.error('collection-stats loadAttrs failed for', this.collection.slug, err);
      } finally {
        this.loading.set(false);
      }
    }
  }

  private async loadAttrs(slug: string) {
    const cacheKey = `${slug}__attr_page`;
    try {
      const raw = localStorage.getItem(cacheKey);
      if (raw) {
        const cached = JSON.parse(raw);
        if (cached.v === CACHE_VERSION) {
          this.typeSection.set(cached.typeSection);
          this.sections.set(cached.sections);
          return;
        }
      }
    } catch {}

    // Prefer cached/static attribute source first to minimize DB reads.
    let attrs: { sha: string; values: Record<string, any> }[] = [];
    try {
      attrs = await this.loadAttrsFromStatic(slug);
    } catch (e) {
      console.warn('loadAttrsFromStatic failed', slug, e);
    }
    if (!attrs.length) {
      try {
        attrs = await this.loadAttrsFromSupabase(slug);
      } catch (e) {
        console.warn('loadAttrsFromSupabase failed', slug, e);
      }
    }

    const total = attrs.length;
    const typeTraitMap: Record<string, { count: number; examples: string[]; shas: string[] }> = {};
    const sectionMap:  Record<string, Record<string, { count: number; examples: string[]; shas: string[] }>> = {};

    for (const item of attrs) {
      for (const [k, v] of Object.entries(item.values || {})) {
        const isType = TYPE_TRAIT_KEYS.includes(k.toLowerCase());
        const vArr = Array.isArray(v) ? v : [String(v)];
        for (const vi of vArr) {
          if (!vi || vi === 'null' || vi === 'undefined') continue;
          if (isType) {
            if (!typeTraitMap[vi]) typeTraitMap[vi] = { count: 0, examples: [], shas: [] };
            typeTraitMap[vi].count++;
          } else {
            if (!sectionMap[k]) sectionMap[k] = {};
            if (!sectionMap[k][vi]) sectionMap[k][vi] = { count: 0, examples: [], shas: [] };
            sectionMap[k][vi].count++;
          }
        }
      }
    }

    const toRow = (name: string, traitType: string, d: { count: number; examples: string[]; shas: string[] }) => {
      const pctNum = (d.count / total) * 100;
      return { name, traitType, count: d.count, pct: pctNum.toFixed(1) + '%', rarity: rarityTier(d.count, pctNum), examples: d.examples, exampleShas: d.shas };
    };

    this.typeSection.set({
      name: 'Phunk Types',
      rows: Object.entries(typeTraitMap).map(([n, d]) => toRow(n, 'Type', d)).sort((a, b) => a.count - b.count),
    });
    this.sections.set(
      Object.entries(sectionMap)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([traitType, valMap]) => ({
          name: traitType,
          rows: Object.entries(valMap).map(([n, d]) => toRow(n, traitType, d)).sort((a, b) => a.count - b.count),
        }))
    );
  }

  private async loadAttrsFromStatic(slug: string): Promise<{ sha: string; values: Record<string, any> }[]> {
    const attributeMap = await firstValueFrom(this.dataSvc.getAttributes(slug));
    if (!attributeMap) return [];

    return Object.entries(attributeMap).map(([sha, attrs]) => {
      const values: Record<string, any> = {};
      for (const attr of attrs || []) {
        if (!attr?.k) continue;
        const key = String(attr.k);
        const raw = (attr as any).v;
        if (raw === null || raw === undefined) continue;

        const valueArr = (Array.isArray(raw) ? raw : [raw])
          .map(v => String(v))
          .filter(v => v && v !== 'null' && v !== 'undefined');

        if (!valueArr.length) continue;
        values[key] = valueArr.length === 1 ? valueArr[0] : valueArr;
      }
      return { sha, values };
    });
  }

  private async loadAttrsFromSupabase(slug: string): Promise<{ sha: string; values: Record<string, any> }[]> {
    let attrs: { sha: string; values: Record<string, any> }[] = [];
    let offset = 0;
    while (true) {
      const { data } = await supabase
        .from('attributes_new')
        .select('sha, values')
        .eq('slug', slug)
        .range(offset, offset + 999);
      if (!data?.length) break;
      attrs.push(...data);
      if (data.length < 1000) break;
      offset += 1000;
    }
    return attrs;
  }
}
