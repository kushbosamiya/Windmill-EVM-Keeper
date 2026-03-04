import { logger } from '@windmill/shared';
import { provider } from './provider';
import { priceAt, windmillRead, windmillWrite } from './windmill';

export interface StoredOrder {
    orderId: bigint;
    maker: string;
    buyToken: string;
    sellToken: string;
    startPrice: bigint;
    slope: bigint; // negative = BUY, positive = SELL
    expiry: bigint;
    placedAt: bigint;
}

type OrderPlacedArgs = readonly [
    bigint,
    string,
    string,
    string,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
    bigint,
];
type OrderCancelledArgs = readonly [bigint, string, bigint];
type OrderMatchedArgs = readonly [bigint, bigint, bigint, bigint, bigint, string];

const MAX_TIMER_MS = 2_147_483_647;

const knownOrders = new Map<string, StoredOrder>();
const scheduledPairs = new Map<string, ReturnType<typeof setTimeout>>();
const orderExpiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

const orderPlacedFilter = windmillRead.filters['OrderPlaced']();
const orderCancelledFilter = windmillRead.filters['OrderCancelled']();
const orderMatchedFilter = windmillRead.filters['OrderMatched']();

let orderPlacedListener: ((
    orderId: bigint,
    maker: string,
    buyToken: string,
    sellToken: string,
    buyAmount: bigint,
    sellAmount: bigint,
    startPrice: bigint,
    slope: bigint,
    endPrice: bigint,
    expiry: bigint,
    event: { log: { blockNumber: number } }
) => void) | null = null;
let orderCancelledListener: ((orderId: bigint) => void) | null = null;
let orderMatchedListener: ((buyOrderId: bigint, sellOrderId: bigint) => void) | null = null;

export function pairKey(a: bigint, b: bigint): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
}

function containsOrderId(pair: string, orderId: string): boolean {
    return pair.startsWith(`${orderId}:`) || pair.endsWith(`:${orderId}`);
}

function clearScheduledPairsForOrder(orderId: bigint): void {
    const id = orderId.toString();
    for (const [key, timer] of scheduledPairs.entries()) {
        if (!containsOrderId(key, id)) continue;
        clearTimeout(timer);
        scheduledPairs.delete(key);
    }
}

function deactivateOrder(orderId: bigint, reason: 'cancelled' | 'matched' | 'expired'): void {
    const id = orderId.toString();
    knownOrders.delete(id);
    clearScheduledPairsForOrder(orderId);

    const expiryTimer = orderExpiryTimers.get(id);
    if (expiryTimer) {
        clearTimeout(expiryTimer);
        orderExpiryTimers.delete(id);
    }

    logger.debug({ orderId: id, reason }, 'Order removed from scheduler');
}

async function latestChainTimestamp(): Promise<bigint | null> {
    const block = await provider.getBlock('latest');
    if (!block) return null;
    return BigInt(block.timestamp);
}

// t* = (b0 − s0 + bs·tb + ss·ts) / (bs + ss)
// where bs = |buy.slope|, ss = sell.slope, tb/ts = placedAt timestamps.
export function computeCrossingTime(buy: StoredOrder, sell: StoredOrder): bigint | null {
    const bs = -buy.slope;
    const ss = sell.slope;
    if (bs + ss === 0n) return null;
    const numerator = buy.startPrice - sell.startPrice + bs * buy.placedAt + ss * sell.placedAt;
    return numerator / (bs + ss) + 1n; // +1 rounds up so bp >= sp holds at t*
}

async function attemptMatch(buyId: bigint, sellId: bigint): Promise<void> {
    const key = pairKey(buyId, sellId);
    scheduledPairs.delete(key);

    const now = await latestChainTimestamp();
    if (now === null) return;

    try {
        const bp = await priceAt(buyId, now);
        const sp = await priceAt(sellId, now);
        if (bp < sp) {
            logger.debug({ buyId: buyId.toString(), sellId: sellId.toString() }, 'Scheduled match: not yet crossed');
            return;
        }
    } catch (err) {
        logger.debug({ buyId: buyId.toString(), sellId: sellId.toString(), err }, 'priceAt failed, skipping');
        return;
    }

    logger.info({ buyId: buyId.toString(), sellId: sellId.toString() }, 'Crossing time reached - submitting');

    for (const [a, b] of [[buyId, sellId], [sellId, buyId]] as [bigint, bigint][]) {
        try {
            const tx = await windmillWrite.matchOrders(a, b);
            const receipt = await tx.wait();
            if (!receipt) {
                logger.error({ a: a.toString(), b: b.toString() }, 'Scheduled match returned no receipt');
                continue;
            }
            logger.info({ txHash: receipt.hash, a: a.toString(), b: b.toString() }, 'Scheduled match confirmed');
            return;
        } catch (err) {
            logger.error({ err, a: a.toString(), b: b.toString() }, 'matchOrders failed');
        }
    }

    logger.warn({ buyId: buyId.toString(), sellId: sellId.toString() }, 'Both orderings reverted');
}

async function schedulePair(a: StoredOrder, b: StoredOrder): Promise<void> {
    const [buy, sell] = a.slope < 0n ? [a, b] : [b, a];
    if (buy.slope >= 0n || sell.slope <= 0n) return;

    if (
        buy.buyToken.toLowerCase() !== sell.sellToken.toLowerCase() ||
        buy.sellToken.toLowerCase() !== sell.buyToken.toLowerCase()
    ) return;

    if (buy.maker.toLowerCase() === sell.maker.toLowerCase()) return;

    const key = pairKey(buy.orderId, sell.orderId);
    if (scheduledPairs.has(key)) return;

    const tStar = computeCrossingTime(buy, sell);
    if (tStar === null) return;

    const nowSec = await latestChainTimestamp();
    if (nowSec === null) return;

    const delaySec = tStar > nowSec ? tStar - nowSec : 0n;
    if (delaySec > 86400n) return; // skip if >24 h out; polling loop will catch it

    const delayMs = Number(delaySec) * 1000 + 500; // +500 ms block-variance buffer
    logger.debug({ buyId: buy.orderId.toString(), sellId: sell.orderId.toString(), tStar: tStar.toString(), delayMs }, 'Scheduling crossing');

    const timer = setTimeout(() => {
        void attemptMatch(buy.orderId, sell.orderId).catch((err) =>
            logger.error({ err }, 'Error in scheduled match attempt')
        );
    }, delayMs);

    scheduledPairs.set(key, timer);
}

function scheduleOrderExpiry(order: StoredOrder): void {
    const id = order.orderId.toString();
    const existingTimer = orderExpiryTimers.get(id);
    if (existingTimer) clearTimeout(existingTimer);

    const schedule = async (): Promise<void> => {
        const nowSec = await latestChainTimestamp();
        if (nowSec === null) return;

        if (order.expiry <= nowSec) {
            deactivateOrder(order.orderId, 'expired');
            return;
        }

        const remainingMs = Number(order.expiry - nowSec) * 1000;
        const delayMs = Math.min(remainingMs, MAX_TIMER_MS);
        const timer = setTimeout(() => {
            void schedule().catch((err) => logger.error({ err, orderId: id }, 'Order expiry reschedule failed'));
        }, delayMs);
        orderExpiryTimers.set(id, timer);
    };

    void schedule().catch((err) => logger.error({ err, orderId: id }, 'Failed to schedule order expiry'));
}

async function onOrderPlaced(
    orderId: bigint,
    maker: string,
    buyToken: string,
    sellToken: string,
    _buyAmount: bigint,
    _sellAmount: bigint,
    startPrice: bigint,
    slope: bigint,
    _endPrice: bigint,
    expiry: bigint,
    event: { log: { blockNumber: number } }
): Promise<void> {
    const block = await provider.getBlock(event.log.blockNumber);
    const fallbackNow = await latestChainTimestamp();
    const placedAt = block ? BigInt(block.timestamp) : (fallbackNow ?? 0n);

    const newOrder: StoredOrder = { orderId, maker, buyToken, sellToken, startPrice, slope, expiry, placedAt };
    knownOrders.set(orderId.toString(), newOrder);
    scheduleOrderExpiry(newOrder);
    logger.debug({ orderId: orderId.toString() }, 'Order indexed');

    for (const existing of knownOrders.values()) {
        if (existing.orderId === orderId) continue;
        void schedulePair(newOrder, existing).catch((err) =>
            logger.error({ err, orderId: orderId.toString(), existing: existing.orderId.toString() }, 'Failed to schedule pair')
        );
    }
}

export async function startScheduler(): Promise<void> {
    logger.info('Scheduler: replaying historical events');
    try {
        const placedEvents = await windmillRead.queryFilter(orderPlacedFilter);
        for (const ev of placedEvents) {
            if (!('args' in ev)) continue;
            const args = ev.args as unknown as OrderPlacedArgs | undefined;
            if (!args) continue;
            const [
                orderId,
                maker,
                buyToken,
                sellToken,
                buyAmount,
                sellAmount,
                startPrice,
                slope,
                endPrice,
                expiry,
            ] = args;
            await onOrderPlaced(
                orderId,
                maker,
                buyToken,
                sellToken,
                buyAmount,
                sellAmount,
                startPrice,
                slope,
                endPrice,
                expiry,
                { log: { blockNumber: ev.blockNumber } }
            );
        }

        const cancelledEvents = await windmillRead.queryFilter(orderCancelledFilter);
        for (const ev of cancelledEvents) {
            if (!('args' in ev)) continue;
            const args = ev.args as unknown as OrderCancelledArgs | undefined;
            if (!args) continue;
            deactivateOrder(args[0], 'cancelled');
        }

        const matchedEvents = await windmillRead.queryFilter(orderMatchedFilter);
        for (const ev of matchedEvents) {
            if (!('args' in ev)) continue;
            const args = ev.args as unknown as OrderMatchedArgs | undefined;
            if (!args) continue;
            deactivateOrder(args[0], 'matched');
            deactivateOrder(args[1], 'matched');
        }

        logger.info({ count: placedEvents.length }, 'Scheduler: replay complete');
    } catch (err) {
        logger.warn({ err }, 'Scheduler: replay failed - falling back to polling');
    }

    orderPlacedListener = (
        orderId,
        maker,
        buyToken,
        sellToken,
        buyAmount,
        sellAmount,
        startPrice,
        slope,
        endPrice,
        expiry,
        event
    ): void => {
        void onOrderPlaced(
            orderId,
            maker,
            buyToken,
            sellToken,
            buyAmount,
            sellAmount,
            startPrice,
            slope,
            endPrice,
            expiry,
            event
        ).catch((err) => logger.error({ err }, 'Scheduler: OrderPlaced handler error'));
    };
    orderCancelledListener = (orderId: bigint): void => {
        deactivateOrder(orderId, 'cancelled');
    };
    orderMatchedListener = (buyOrderId: bigint, sellOrderId: bigint): void => {
        deactivateOrder(buyOrderId, 'matched');
        deactivateOrder(sellOrderId, 'matched');
    };

    windmillRead.on(orderPlacedFilter, orderPlacedListener);
    windmillRead.on(orderCancelledFilter, orderCancelledListener);
    windmillRead.on(orderMatchedFilter, orderMatchedListener);

    logger.info('Scheduler: live subscription active');
}

export function stopScheduler(): void {
    if (orderPlacedListener) {
        windmillRead.off(orderPlacedFilter, orderPlacedListener);
        orderPlacedListener = null;
    }
    if (orderCancelledListener) {
        windmillRead.off(orderCancelledFilter, orderCancelledListener);
        orderCancelledListener = null;
    }
    if (orderMatchedListener) {
        windmillRead.off(orderMatchedFilter, orderMatchedListener);
        orderMatchedListener = null;
    }

    for (const timer of scheduledPairs.values()) clearTimeout(timer);
    for (const timer of orderExpiryTimers.values()) clearTimeout(timer);
    scheduledPairs.clear();
    orderExpiryTimers.clear();
    knownOrders.clear();
    logger.info('Scheduler stopped');
}
