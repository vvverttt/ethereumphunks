import { Pipe, PipeTransform } from '@angular/core';

import { Notification, TxFunction } from '@/models/global-state';
import { Collection } from '@/models/data.state';
import { PhunkPreferencesService } from '@/services/phunk-preferences.service';
import { isErc721c } from '@/constants/erc721c';

type NotificationTexts = {
  titles: {
    [key in TxFunction]: string;
  } & { // Use intersection type to add 'batch' separately
    batch: {
      [key in TxFunction]?: string;
    };
  };
  body: {
    [key in Notification['type']]: {
      message: string;
    };
  };
  classes: {
    [key in TxFunction]: string;
  };
};

@Pipe({
  standalone: true,
  name: 'notifText'
})
export class NotificationPipe implements PipeTransform {

  constructor(private preferences: PhunkPreferencesService) {}

  notifs: NotificationTexts = {
    titles: {
      sendToEscrow: 'Send to Escrow',
      phunkNoLongerForSale: 'Delist %singleName%',
      offerPhunkForSale: 'Offer %singleName% For Sale',
      withdrawBidForPhunk: 'Withdraw Bid For %singleName%',
      acceptBidForPhunk: 'Accept Bid For %singleName%',
      buyPhunk: 'Buy %singleName%',
      enterBidForPhunk: 'Enter Bid For %singleName%',
      enterBid: 'Place Bid On %singleName%',
      withdrawBid: 'Withdraw Bid On %singleName%',
      acceptBid: 'Accept Bid For %singleName%',
      confirmBid: 'Confirm Bid On %singleName%',
      transferPhunk: 'Transfer %singleName%',
      withdrawPhunk: 'Withdraw %singleName% from Escrow',
      purchased: 'Your item Sold!',
      chatMessage: 'New message',
      bridgeOut: 'Bridge %singleName% to Magma',
      bridgeIn: 'Bridge %singleName% to Ethereum',
      mint: 'Inscribing %singleName%',
      tic: 'Inscribing Comment',
      ticDelete: 'Deleting Comment',
      evolvePhunk: 'Evolve %singleName%',
      devolvePhunk: 'Devolve %singleName%',
      freeClaim: 'Claim Free EthsRock',
      auctionAdd: 'Add %singleName% to the Auction',
      batch: {
        sendToEscrow: 'Send <span class="highlight">%length%</span> items to Escrow',
        phunkNoLongerForSale: 'Delist <span class="highlight">%length%</span> items',
        offerPhunkForSale: 'Offer <span class="highlight">%length%</span> items For Sale',
        withdrawBidForPhunk: 'Withdraw Bid For <span class="highlight">%length%</span> items',
        acceptBidForPhunk: 'Accept Bid For <span class="highlight">%length%</span> items',
        buyPhunk: 'Buy <span class="highlight">%length%</span> items',
        enterBidForPhunk: 'Enter Bid For <span class="highlight">%length%</span> items',
        transferPhunk: 'Transfer <span class="highlight">%length%</span> items',
        withdrawPhunk: 'Withdraw <span class="highlight">%length%</span> items from Escrow',
        auctionAdd: 'Add <span class="highlight">%length%</span> items to the Auction',
      },
    },
    body: {
      event: {
        message: 'Sold for <strong><i class="eth-icon"></i>%value%</strong>'
      },
      wallet: {
        message: 'notifSubmitWallet'
      },
      pending: {
        message: 'notifProcessing'
      },
      complete: {
        message: 'notifComplete'
      },
      error: {
        message: 'notifError'
      },
      chat: {
        message: 'newMessage'
      },
    },
    classes: {
      sendToEscrow: 'escrow',
      phunkNoLongerForSale: 'sale',
      offerPhunkForSale: 'sale',
      withdrawBidForPhunk: 'bid',
      acceptBidForPhunk: 'bid',
      buyPhunk: 'sale',
      enterBidForPhunk: 'bid',
      enterBid: 'bid',
      withdrawBid: 'bid',
      acceptBid: 'bid',
      confirmBid: 'bid',
      transferPhunk: 'transfer',
      withdrawPhunk: 'escrow',
      purchased: 'purchased',
      chatMessage: 'chat',
      bridgeIn: 'bridge',
      bridgeOut: 'bridge',
      mint: 'mint',
      tic: 'tic',
      ticDelete: 'tic',
      evolvePhunk: 'evolve',
      devolvePhunk: 'devolve',
      freeClaim: 'free-claim',
      auctionAdd: 'transfer',
    },
  }

  transform(
    notif: Notification,
    collections: { [key: Collection['slug']]: Collection },
    type: 'title' | 'body' | 'class'
  ): string | null {

    if (!notif) return null;

    // console.log({ notif, collections, type })

    if (type === 'class') {
      return this.notifs.classes[notif.function];
    }

    if (type === 'title') {
      let title = this.notifs.titles[notif.function];

      if (notif.isBatch && notif.hashIds) {
        title = this.notifs.titles.batch[notif.function]!.replace('%length%', `${notif.hashIds.length}`);
      }

      if (notif.slug) {
        // ERC-721 pieces say so (never "Ethscription"): "Transfer ERC-721 Phunkmas"
        const name = collections[notif.slug]?.singleName || '';
        title = title.replace('%singleName%', isErc721c(notif.slug) ? `ERC-721 ${name}`.trim() : name);
      }

      if (notif.chatAddress) {
        title = this.notifs.titles.chatMessage;
      }

      return title.replace('%singleName%', 'Ethscription');
    }

    if (type === 'body') {
      if (notif.type === 'event') {
        return `${this.preferences.t('notifSoldFor')} <strong><i class="eth-icon"></i>${notif.value}</strong>`;
      }

      if (notif.isBatch && notif.hashIds) {
        return this.preferences.t(this.notifs.body[notif.type].message);
      }

      return this.preferences.t(this.notifs.body[notif.type].message).replace('%tokenId%', `${notif.tokenId}`);
    }

    return '';
  }
}
