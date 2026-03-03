import { Contract } from 'ethers';
import { logger } from '@windmill/shared';
import { WINDMILL_ABI } from '@windmill/abis';
import { provider, signer } from './provider';
import { config } from './config';
import { priceAt } from './windmill';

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

const knownOrders = new Map<string, StoredOrder>();
const scheduledPairs = new Map<string, ReturnType<typeof setTimeout>>();

const windmillRead = new Contract(config.contractAddress, WINDMILL_ABI, provider);
const windmillWrite = new Contract(config.contractAddress, WINDMILL_ABI, signer);

export function pairKey(a: bigint, b: bigint): string {
    return a < b ? `${a}:${b}` : `${b}:${a}`;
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

    const block = await provider.getBlock('latest');
    if (!block) return;
    const now = BigInt(block.timestamp);

    try {
        const bp = await priceAt(buyId, now);
        const sp = await priceAt(sellId, now);
        if (bp < sp) {
            logger.debug({ buyId: buyId.toString(), sellId: sellId.toString() }, 'Scheduled match: not yet crossed');
            return;
        }
    } catch {
        logger.debug({ buyId: buyId.toString(), sellId: sellId.toString() }, 'priceAt failed, skipping');
        return;
    }

    logger.info({ buyId: buyId.toString(), sellId: sellId.toString() }, 'Crossing time reached — submitting');

    for (const [a, b] of [[buyId, sellId], [sellId, buyId]] as [bigint, bigint][]) {
        try {
            const tx = await (windmillWrite as any)['matchOrders'](a, b);
            const receipt = await tx.wait();
            logger.info({ txHash: receipt.hash, a: a.toString(), b: b.toString() }, 'Scheduled match confirmed');
            return;
        } catch { /* try other ordering */ }
    }

    logger.warn({ buyId: buyId.toString(), sellId: sellId.toString() }, 'Both orderings reverted');
}

function schedulePair(a: StoredOrder, b: StoredOrder): void {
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

    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const delaySec = tStar > nowSec ? tStar - nowSec : 0n;
    if (delaySec > 86400n) return; // skip if >24 h out; polling loop will catch it

    const delayMs = Number(delaySec) * 1000 + 500; // +500 ms block-variance buffer
    logger.debug({ buyId: buy.orderId.toString(), sellId: sell.orderId.toString(), tStar: tStar.toString(), delayMs }, 'Scheduling crossing');

    const timer = setTimeout(() => {
        attemptMatch(buy.orderId, sell.orderId).catch((err) =>
            logger.error({ err }, 'Error in scheduled match attempt')
        );
    }, delayMs);

    scheduledPairs.set(key, timer);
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
    const placedAt = block ? BigInt(block.timestamp) : BigInt(Math.floor(Date.now() / 1000));

    const newOrder: StoredOrder = { orderId, maker, buyToken, sellToken, startPrice, slope, expiry, placedAt };
    knownOrders.set(orderId.toString(), newOrder);
    logger.debug({ orderId: orderId.toString() }, 'Order indexed');

    for (const existing of knownOrders.values()) {
        if (existing.orderId === orderId) continue;
        schedulePair(newOrder, existing);
    }
}

export async function startScheduler(): Promise<void> {
    logger.info('Scheduler: replaying historical events');
    try {
        const events = await windmillRead.queryFilter(windmillRead.filters['OrderPlaced']());
        for (const ev of events) {
            const a = (ev as any).args;
            if (!a) continue;
            await onOrderPlaced(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8], a[9],
                { log: { blockNumber: ev.blockNumber } });
        }
        logger.info({ count: events.length }, 'Scheduler: replay complete');
    } catch (err) {
        logger.warn({ err }, 'Scheduler: replay failed — falling back to polling');
    }

    windmillRead.on(
        windmillRead.filters['OrderPlaced'](),
        (orderId, maker, buyToken, sellToken, buyAmount, sellAmount, startPrice, slope, endPrice, expiry, event) => {
            onOrderPlaced(orderId, maker, buyToken, sellToken, buyAmount, sellAmount, startPrice, slope, endPrice, expiry, event)
                .catch((err) => logger.error({ err }, 'Scheduler: OrderPlaced handler error'));
        }
    );

    logger.info('Scheduler: live subscription active');
}

export function stopScheduler(): void {
    windmillRead.removeAllListeners();
    for (const timer of scheduledPairs.values()) clearTimeout(timer);
    scheduledPairs.clear();
    knownOrders.clear();
    logger.info('Scheduler stopped');
}
