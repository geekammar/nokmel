import type { CartView } from "@/lib/commerce/orders";
import type { CommerceCopy } from "./managed-commerce-copy";
import type { TelegramTextEntity } from "./types";

export function money(value: string, currency: string): string {
  return currency ? `${value} ${currency}` : value;
}

export type StorefrontLine = string | readonly [text: string, style: TelegramTextEntity["type"], start?: number];

export function storefrontText(lines: StorefrontLine[], separator = "\n") {
  const entities: TelegramTextEntity[] = [];
  let text = "";
  for (const [index, line] of lines.entries()) {
    if (index > 0) text += separator;
    if (typeof line === "string") {
      text += line;
      continue;
    }
    const [content, type, start = 0] = line;
    const length = content.length - start;
    if (length > 0) entities.push({ type, offset: text.length + start, length });
    text += content;
  }
  return { text, entities };
}

export function quantityLine(copy: CommerceCopy, quantity: number): StorefrontLine {
  const label = `${copy.quantityLabel}: `;
  return [`${label}${quantity}`, "code", label.length];
}

function cartLinesText(cart: CartView): string {
  return cart.lines
    .map(
      (line) =>
        `${line.name} × ${line.quantity} — ${money(line.lineTotal, cart.currency)}`,
    )
    .join("\n");
}

export function cartText(cart: CartView, copy: CommerceCopy) {
  const lines: StorefrontLine[] = [[copy.cart, "bold"], "", cartLinesText(cart), ""];

  if (cart.unavailableCount > 0) {
    lines.push(copy.cartUnavailableNote, "");
  }

  lines.push(`${copy.subtotal}: ${money(cart.subtotal, cart.currency)}`);
  lines.push(`${copy.deliveryFee}: ${money(cart.deliveryFee, cart.currency)}`);
  lines.push([`${copy.total}: ${money(cart.total, cart.currency)}`, "bold"]);

  return storefrontText(lines);
}

export function richReviewHtml(lines: StorefrontLine[]): string {
  return lines.map((line, index) => {
    const value = typeof line === "string" ? line : line[0];
    const escaped = value
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll("\n", "<br>");
    if (index === 0) return `<h2>${escaped}</h2>`;
    if (!escaped) return "<br>";
    if (typeof line !== "string") return `<p><strong>${escaped}</strong></p>`;
    return `<p>${escaped}</p>`;
  }).join("");
}
