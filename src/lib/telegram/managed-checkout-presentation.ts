import type { CartView, CheckoutReview } from "@/lib/commerce/orders";
import type { CommerceCopy } from "./managed-commerce-copy";
import { money, storefrontText, type StorefrontLine } from "./managed-storefront-format";
import { tokens } from "./tokens";
import type { TelegramInlineKeyboardButton } from "./types";

export type CheckoutPaymentMethods = {
  codEnabled: boolean;
  vodafoneCashEnabled: boolean;
};

export function checkoutPhoneText(cart: CartView, copy: CommerceCopy) {
  return storefrontText([
    [copy.checkout, "bold"],
    "",
    copy.phonePrompt,
    "",
    [`${copy.total}: ${money(cart.total, cart.currency)}`, "bold"],
  ]);
}

export function reviewKeyboard(
  review: Pick<CheckoutReview, "cartId" | "quoteVersion">,
  copy: CommerceCopy,
  methods: CheckoutPaymentMethods,
) {
  const rows: TelegramInlineKeyboardButton[][] = [];
  if (methods.codEnabled) {
    rows.push([{
      text: copy.confirmButton,
      style: "success",
      callback_data: tokens.confirmCod(review.cartId, review.quoteVersion),
    }]);
  }
  if (methods.vodafoneCashEnabled) {
    rows.push([{
      text: copy.payWithVodafoneCash,
      style: "success",
      callback_data: tokens.confirmVodafoneCash(review.cartId, review.quoteVersion),
    }]);
  }
  rows.push([{ text: copy.backToCart, callback_data: tokens.backToCart(review.cartId) }]);
  rows.push([
    { text: copy.home, callback_data: tokens.home() },
    { text: copy.languageButton, callback_data: tokens.languages() },
  ]);
  return { inline_keyboard: rows };
}

export function reviewLines(
  review: CheckoutReview,
  copy: CommerceCopy,
  methods: CheckoutPaymentMethods,
): StorefrontLine[] {
  const payment = [];
  if (methods.codEnabled) payment.push(copy.cashOnDelivery);
  if (methods.vodafoneCashEnabled) payment.push(copy.vodafoneCash);
  return [
    [copy.reviewTitle, "bold"],
    "",
    ...review.lines.map(
      (line) =>
        `${line.name} × ${line.quantity} — ${line.unitPrice} × ${line.quantity} = ${money(line.lineTotal, review.currency)}`,
    ),
    "",
    `${copy.subtotal}: ${money(review.subtotal, review.currency)}`,
    `${copy.deliveryFee}: ${money(review.deliveryFee, review.currency)}`,
    [`${copy.total}: ${money(review.total, review.currency)}`, "bold"],
    `${copy.paymentLabel}: ${payment.join(" / ")}`,
    "",
    `${copy.nameLabel}: ${review.customerName}`,
    `${copy.phoneLabel}: ${review.customerPhone}`,
    `${copy.addressLabel}: ${review.deliveryAddress}`,
    "",
    payment.length > 1 ? copy.choosePayment : copy.reviewInstruction,
  ];
}

