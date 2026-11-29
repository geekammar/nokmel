import { describe, expect, it } from "vitest";
import { managedCommerceCopy } from "../managed-commerce-copy";
import { reviewKeyboard } from "../managed-checkout-presentation";

describe("checkout payment actions", () => {
  it.each([
    { codEnabled: true, vodafoneCashEnabled: false, expected: ["cc:"] },
    { codEnabled: false, vodafoneCashEnabled: true, expected: ["cv:"] },
    { codEnabled: true, vodafoneCashEnabled: true, expected: ["cc:", "cv:"] },
    { codEnabled: false, vodafoneCashEnabled: false, expected: [] },
  ])("offers only the enabled payment methods ($expected)", ({ expected, ...methods }) => {
    const keyboard = reviewKeyboard(
      { cartId: "00000000-0000-4000-8000-000000000001", quoteVersion: 1 },
      managedCommerceCopy("ar"),
      methods,
    );

    const paymentActions = keyboard.inline_keyboard.flat()
      .filter((button) => button.style === "success")
      .map((button) => button.callback_data?.slice(0, 3));
    expect(paymentActions).toEqual(expected);
  });
});
