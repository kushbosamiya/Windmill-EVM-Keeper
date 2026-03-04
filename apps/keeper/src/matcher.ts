import { logger } from '@windmill/shared';
import { provider } from './provider';
import { windmillRead, windmillWrite, getOrder, getPairOrderIds, priceAt } from './windmill';

async function tryMatch(buyId: bigint, sellId: bigint): Promise<string | null> {
    try {
        const tx = await windmillWrite.matchOrders(buyId, sellId);
        const receipt = await tx.wait();
        if (!receipt) {
            logger.error({ buyId: buyId.toString(), sellId: sellId.toString() }, 'matchOrders returned no receipt');
            return null;
        }
        return receipt.hash;
    } catch (err) {
        logger.error({ buyId: buyId.toString(), sellId: sellId.toString(), err }, 'matchOrders failed');
        return null;
    }
}

export async function runMatchCycle(): Promise<void> {
    const block = await provider.getBlock('latest');
    if (!block) return;
    const now = BigInt(block.timestamp);

    const nextId = await windmillRead['nextOrderId']() as bigint;
    if (nextId === 0n) { logger.debug('No orders placed yet'); return; }

    const attemptedPairs = new Set<string>();
    let attempted = 0;
    let confirmed = 0;

    for (let id = 0n; id < nextId; id++) {
        const order = await getOrder(id);
        if (!order.active || order.expiry <= now) continue;

        const counterpartIds = await getPairOrderIds(order.sellToken, order.buyToken);

        for (const counterId of counterpartIds) {
            if (counterId === id) continue;

            const pairKey = id < counterId ? `${id}:${counterId}` : `${counterId}:${id}`;
            if (attemptedPairs.has(pairKey)) continue;
            attemptedPairs.add(pairKey);

            const counterOrder = await getOrder(counterId);
            if (!counterOrder.active || counterOrder.expiry <= now) continue;

            const tokensMatch =
                order.buyToken.toLowerCase() === counterOrder.sellToken.toLowerCase() &&
                order.sellToken.toLowerCase() === counterOrder.buyToken.toLowerCase();
            if (!tokensMatch) continue;

            if (order.maker.toLowerCase() === counterOrder.maker.toLowerCase()) continue;

            const bp = await priceAt(id, now);
            const sp = await priceAt(counterId, now);
            if (bp < sp) continue;

            logger.info({ a: id.toString(), b: counterId.toString(), bp: bp.toString(), sp: sp.toString() }, 'Prices crossed');
            attempted++;

            // Contract enforces side (BUY/SELL) — try both orderings.
            let hash = await tryMatch(id, counterId);
            if (!hash) hash = await tryMatch(counterId, id);

            if (hash) {
                confirmed++;
                logger.info({ txHash: hash, a: id.toString(), b: counterId.toString() }, 'Match confirmed');
            } else {
                logger.warn({ a: id.toString(), b: counterId.toString() }, 'Both orderings reverted');
            }
        }
    }

    logger.info({ block: block.number, attempted, confirmed }, 'Cycle complete');
}
