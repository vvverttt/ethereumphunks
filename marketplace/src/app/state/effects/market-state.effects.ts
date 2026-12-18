import { IS_BOT } from '@/utils/is-bot';
import { GlobalState } from '@/models/global-state';
import { Injectable } from '@angular/core';
import { Actions, createEffect, ofType } from '@ngrx/effects';
import { ROUTER_NAVIGATION, RouterNavigationPayload, getRouterSelectors } from '@ngrx/router-store';
import { Store } from '@ngrx/store';

import { combineLatest, distinctUntilChanged, EMPTY, filter, from, map, mergeMap, of, scan, switchMap, tap, withLatestFrom } from 'rxjs';

import * as marketStateActions from '../actions/market-state.actions';
import * as marketStateSelectors from '../selectors/market-state.selectors';

import * as dataStateActions from '../actions/data-state.actions';
import * as dataStateSelectors from '../selectors/data-state.selectors';

import * as appStateActions from '../actions/app-state.actions';
import * as appStateSelectors from '../selectors/app-state.selectors';

import { DataService } from '@/services/data.service';
import { MarketState } from '@/models/market.state';

import { Phunk, Event } from '@/models/db';
@Injectable()
export class MarketStateEffects {

  defaultFetchLength = 249;

  setMarketFromRoute$ = createEffect(() => this.actions$.pipe(
    ofType(ROUTER_NAVIGATION),
    withLatestFrom(
      this.store.select(getRouterSelectors().selectQueryParams),
      this.store.select(getRouterSelectors().selectRouteParams),
      this.store.select(appStateSelectors.selectConfig),
    ),
    mergeMap(([{ payload }, queryParams, routeParams, config]) => {
      const actions: any[] = [
        marketStateActions.setMarketType({ marketType: routeParams['marketType'] }),
      ];

      // console.log({ payload, queryParams, routeParams, config });

      // Use route params if available
      let marketSlug = routeParams['slug'];

      // Use default slug if no slug is available
      const { event } = payload as RouterNavigationPayload;
      if (event.urlAfterRedirects === '/') marketSlug = config.defaultCollection;
      // if (routeParams['marketType'] === 'user') marketSlug = 'user';

      // Set market slug if available
      if (marketSlug) actions.push(marketStateActions.setMarketSlug({ marketSlug }));
      actions.push(marketStateActions.setActiveTraitFilters({ traitFilters: queryParams }));
      // console.log({marketSlug});
      return actions;
    })
  ));

  onMarketTypeChanged$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setMarketType),
    withLatestFrom(
      this.store.select(marketStateSelectors.selectMarketType),
      this.store.select(getRouterSelectors().selectRouteParam('slug')),
      this.store.select(getRouterSelectors().selectQueryParam('address')),
    ),
    filter(([, marketType]) => marketType !== 'all'),
    switchMap(([action, marketType, marketSlug, queryAddress]) => {
      // Likely exited market route so we clear some state

      // console.log({ action, marketType, marketSlug, queryAddress });

      if (!marketType || !marketSlug) {
        return EMPTY;
      }

      if (queryAddress && typeof queryAddress === 'string') {
        return this.store.select(appStateSelectors.selectWalletAddress).pipe(
          switchMap((res) => {
            if (res && res === queryAddress?.toLowerCase()) {
              // if (marketType === 'bids') return this.store.select(dataStateSelectors.selectUserOpenBids);
              return this.store.select(marketStateSelectors.selectOwned);
            } else {
              return this.dataSvc.fetchOwned(queryAddress, marketSlug);
            }
          }),
        );
      }

      if (marketType === 'listings') return this.store.select(marketStateSelectors.selectListings);
      if (marketType === 'bids') return this.store.select(marketStateSelectors.selectBids);
      if (marketType === 'activity') return this.store.select(dataStateSelectors.selectEvents).pipe(
        map((events) => {
          return events?.map((event) => {
            return {
              hashId: event.hashId,
              tokenId: event.tokenId,
              sha: event.sha,
              event: event,
            } as Phunk;
          }) || [];
        })
      );

      return of([]);
    }),
    // tap((data) => console.log('onMarketTypeChanged$', data)),
    map((data) => ({ data, total: data.length })),
    map((activeMarketRouteData: MarketState['activeMarketRouteData']) =>
      marketStateActions.setActiveMarketRouteData({ activeMarketRouteData })
    ),
  ));

  fetchMarketData$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setMarketSlug),
    // every item of the collection with its listings and bids (thousands of rows): crawlers land
    // on item pages by the thousand and never use it, so they skip it
    filter(() => !IS_BOT),
    distinctUntilChanged((a, b) => a.marketSlug === b.marketSlug),
    switchMap(({ marketSlug }) => this.dataSvc.fetchMarketData(marketSlug)),
    // tap((marketData) => console.log('fetchMarketData$', marketData)),
    map((marketData) => marketStateActions.setMarketData({ marketData }))
  ));

  fetchEvents$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setMarketSlug),
    distinctUntilChanged((a, b) => a.marketSlug === b.marketSlug),
    switchMap(({ marketSlug }) => {
      // Clear old events immediately on collection switch
      this.store.dispatch(dataStateActions.setEvents({ events: [] }));
      const starts: Record<string, number[]> = {};
      return combineLatest([
        this.store.select(appStateSelectors.selectEventTypeFilter),
        this.store.select(appStateSelectors.selectEventPage)
      ]).pipe(
        // tap(([eventTypeFilter, page]) => console.log('fetchEvents$', {eventTypeFilter, page})),
        // Each page starts where the previous one stopped reading: fetchEvents may read several
        // pages' worth when hidden escrow deposits leave one nearly empty (nextOffset).
        switchMap(([eventTypeFilter, page]) => {
          const key = String(eventTypeFilter);
          if (page === 0 || !starts[key]) starts[key] = [0];
          const offset = starts[key][page] ?? page * 48;
          return this.dataSvc.fetchEvents(offset, 48, eventTypeFilter, marketSlug).pipe(
            tap(events => { const n = (events as any)?.nextOffset; if (typeof n === 'number') starts[key][page + 1] = n; }),
            map(events => ({ events, page }))
          );
        }),
        scan((acc, { events, page }) => {
          if (page === 0) return events;
          // fetchEvents reads past a page that hidden escrow deposits left nearly empty, so
          // the next page can start with rows already shown: drop those.
          const key = (e: any) => [e.hashId, e.type, e.from, e.to, e.blockTimestamp, e.value].join('|');
          const seen = new Set(acc.map(key));
          return [...acc, ...(events ?? []).filter((e) => !seen.has(key(e)))];
        }, [] as Event[]),
      );
    }),
    // tap((events) => console.log('fetchEvents$', events)),
    map((events) => dataStateActions.setEvents({ events })),
  ));

  // Handle pager reset
  resetEventPage$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setMarketSlug),
    distinctUntilChanged((a, b) => a.marketSlug === b.marketSlug),
    switchMap(() => this.store.select(appStateSelectors.selectEventTypeFilter).pipe(
      distinctUntilChanged(),
      map(() => appStateActions.setEventPage({ page: 0 }))
    ))
  ));

  fetchAll$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setMarketSlug),
    distinctUntilChanged((a, b) => a.marketSlug === b.marketSlug),
    switchMap(({ marketSlug }) => {
      // Only fetch first page initially, pagination loads more as needed
      return this.dataSvc.fetchAllWithPagination(marketSlug, 0, this.defaultFetchLength + 1, {}).pipe(
        map((data: MarketState['activeMarketRouteData']) => data.data)
      );
    }),
    map((all: Phunk[]) => marketStateActions.setAll({ all })),
  ));

  fetchOwned$ = createEffect(() => this.actions$.pipe(
    ofType(appStateActions.setWalletAddress),
    distinctUntilChanged((a, b) => a.walletAddress === b.walletAddress),
    switchMap(({ walletAddress }) => {
      if (!walletAddress) return of([]);
      return this.store.select(marketStateSelectors.selectMarketSlug).pipe(
        distinctUntilChanged(),
        switchMap((slug) => this.dataSvc.fetchOwned(walletAddress, slug)),
      );
    }),
    // tap((phunks) => console.log('fetchOwned$', phunks)),
    map((phunks) => marketStateActions.setOwned({ owned: phunks })),
  ));

  paginateAll$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setPagination),
    // distinctUntilChanged((a, b) => a.pagination.fromIndex === b.pagination.fromIndex),
    withLatestFrom(
      this.store.select(marketStateSelectors.selectMarketSlug),
      this.store.select(marketStateSelectors.selectMarketType),
      this.store.select(marketStateSelectors.selectActiveMarketRouteData),
      this.store.select(marketStateSelectors.selectActiveTraitFilters),
      this.store.select(appStateSelectors.selectConfig),
    ),
    filter(([action, , marketType]) => {
      return marketType === 'all' && (this.defaultFetchLength + 1) <= action.pagination.toIndex;
    }),
    // tap((action) => console.log('paginateAll', action)),
    switchMap(([action, marketSlug, marketType, routeData, traitFilters, config]) => {
      const preset = marketSlug ? (config?.collectionTraitFilters?.[marketSlug] ?? {}) : {};
      const effectiveFilters = Object.keys(preset).length ? { ...preset, ...traitFilters } : traitFilters;
      return this.dataSvc.fetchAllWithPagination(
        marketSlug,
        action.pagination.fromIndex,
        action.pagination.toIndex,
        effectiveFilters
      ).pipe(
        map((data: MarketState['activeMarketRouteData']) => {
          const combinedData = [...routeData.data, ...data.data];
          // Use the new total if it's greater than 0, otherwise preserve existing total or use combined data length
          const total = data.total > 0 ? data.total : (routeData.total > 0 ? routeData.total : combinedData.length);
          return {
            data: combinedData,
            total: total,
          };
        })
      );
    }),
    map((activeMarketRouteData: MarketState['activeMarketRouteData']) =>
      marketStateActions.setActiveMarketRouteData({ activeMarketRouteData })
    ),
  ));

  /** the "all" grid's filtered reads, by collection + filters */
  private allReads = new Map<string, { at: number; data: MarketState['activeMarketRouteData'] }>();

  setTraitFilter$ = createEffect(() => this.actions$.pipe(
    ofType(marketStateActions.setActiveTraitFilters),
    withLatestFrom(
      this.store.select(marketStateSelectors.selectMarketType),
      this.store.select(marketStateSelectors.selectMarketSlug),
      this.store.select(marketStateSelectors.selectActiveTraitFilters),
      this.store.select(appStateSelectors.selectConfig),
    ),
    filter(([action, marketType]) => marketType === 'all' && !IS_BOT),
    switchMap(([action, marketType, slug, traitFilters, config]) => {
      // RPC filters via attributes_new table; no client-side re-filtering needed
      const fetchLength = 10000;
      const preset = slug ? (config?.collectionTraitFilters?.[slug] ?? {}) : {};
      const effectiveFilters = Object.keys(preset).length ? { ...preset, ...traitFilters } : traitFilters;

      // every page change re-sends the filters: the same collection and filters within 5 minutes
      // reuse the last read instead of reading up to 10,000 rows again
      const key = slug + '|' + JSON.stringify(effectiveFilters ?? {});
      const hit = this.allReads.get(key);
      const read$ = hit && Date.now() - hit.at < 5 * 60_000
        ? of(hit.data)
        : this.dataSvc.fetchAllWithPagination(slug, 0, fetchLength, effectiveFilters).pipe(
          // an empty answer may be a failed read (the fetch swallows errors): never keep it
          tap((data: MarketState['activeMarketRouteData']) => { if ((data as any)?.data?.length || (data as any)?.total) this.allReads.set(key, { at: Date.now(), data }); }),
        );

      return read$.pipe(
        mergeMap((data: MarketState['activeMarketRouteData']) => [
          marketStateActions.setActiveMarketRouteData({ activeMarketRouteData: data })
        ]),
      );
    })
  ));

  // setUserOpenBids$ = createEffect(() => this.actions$.pipe(
  //   ofType(marketStateActions.setMarketData),
  //   switchMap((action) => {
  //     return this.store.select(appStateSelectors.selectWalletAddress).pipe(
  //       map((address) => {
  //         return dataStateActions.setUserOpenBids({
  //           userOpenBids: action.marketData?.filter((item) => item.bid && item.bid?.fromAddress === address) || []
  //         });
  //       })
  //     );
  //   })
  // ));

  // fetchMarketStats$ = createEffect(() => this.actions$.pipe(
  //   ofType(marketStateActions.setMarketSlug),
  //   switchMap((action) => this.dataSvc.fetchStats(action.marketSlug).pipe(
  //     tap((stats) => console.log('fetchMarketStats$', action, stats)),
  //   )),
  // ), { dispatch: false });

  constructor(
    private store: Store<GlobalState>,
    private actions$: Actions,
    private dataSvc: DataService
  ) {}

}
