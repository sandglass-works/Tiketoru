/** Checkout が開かれる前に、戻る・読み直す操作の行き先を本人の注文に確定する。 */
export async function continuePayment(
  payment: { nextAction?: string },
  openOrder: () => Promise<unknown>,
  leave: (url: string) => void,
) {
  await openOrder();
  if (payment.nextAction) leave(payment.nextAction);
}
