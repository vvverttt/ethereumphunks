import { Component, HostListener, inject, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { RouterModule } from '@angular/router';
import { Store } from '@ngrx/store';

import { GlobalState } from '@/models/global-state';
import { CartService, CartItem } from '@/services/cart.service';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { PhunkImageComponent } from '@/components/phunk-image/phunk-image.component';
import { WeiToEthPipe } from '@/pipes/wei-to-eth.pipe';
import { FiatPipe } from '@/pipes/fiat.pipe';
import { TokenNumberPipe } from '@/pipes/token-number.pipe';
import { ItemLinkPipe } from '@/pipes/item-link.pipe';
import * as dataStateSelectors from '@/state/selectors/data-state.selectors';
import * as appStateSelectors from '@/state/selectors/app-state.selectors';

/** Floating cart button (bottom-left, only while the cart has items) and the cart drawer. */
@Component({
  selector: 'app-cart',
  standalone: true,
  imports: [CommonModule, RouterModule, PhunkImageComponent, WeiToEthPipe, FiatPipe, TokenNumberPipe, ItemLinkPipe],
  templateUrl: './cart.component.html',
  styleUrls: ['./cart.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
})
export class CartComponent {
  readonly cart = inject(CartService);
  private readonly prefs = inject(PhunkPreferencesService);
  private readonly store = inject(Store<GlobalState>);

  readonly usd$ = this.store.select(dataStateSelectors.selectDisplayUsd);
  readonly connected$ = this.store.select(appStateSelectors.selectConnected);

  t(key: string, params?: Record<string, string | number>): string { return this.prefs.t(key, params); }

  /** what the item page link needs */
  asLink(i: CartItem) { return { slug: i.slug, hashId: i.hashId, tokenId: i.tokenId }; }

  @HostListener('document:keydown.escape') onEscape(): void { if (this.cart.open()) this.cart.open.set(false); }
}
