import { vi, describe, test, expect } from 'vitest';

vi.mock('../config', () => ({
    config: {
        rpcUrl: process.env['RPC_URL']!,
        privateKey: process.env['PRIVATE_KEY']!,
        contractAddress: process.env['CONTRACT_ADDRESS']!,
        pollIntervalMs: parseInt(process.env['POLL_INTERVAL_MS'] ?? '5000', 10),
    },
}));

vi.mock('../provider', () => ({
    provider: { getBlock: vi.fn() },
    signer: {},
}));

vi.mock('../windmill', () => ({
    priceAt: vi.fn(),
    windmillRead: {
        filters: {
            OrderPlaced: () => ({}),
            OrderCancelled: () => ({}),
            OrderMatched: () => ({}),
        },
        queryFilter: vi.fn().mockResolvedValue([]),
        on: vi.fn(),
        off: vi.fn(),
    },
    windmillWrite: {
        matchOrders: vi.fn(),
    },
}));

vi.mock('@windmill/shared', () => ({
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@windmill/abis', () => ({
    WINDMILL_ABI: [],
}));

import { computeCrossingTime, pairKey, type StoredOrder } from '../scheduler';

//  helpers 

const BUY_TOKEN = process.env['TEST_BUY_TOKEN']!;
const SELL_TOKEN = process.env['TEST_SELL_TOKEN']!;
const MAKER_A = process.env['TEST_MAKER_A']!;
const MAKER_B = process.env['TEST_MAKER_B']!;

function makeOrder(overrides: Partial<StoredOrder> & Pick<StoredOrder, 'slope' | 'startPrice' | 'placedAt'>): StoredOrder {
    return {
        orderId: 0n,
        maker: MAKER_A,
        buyToken: BUY_TOKEN,
        sellToken: SELL_TOKEN,
        expiry: 9_999_999_999n,
        ...overrides,
    };
}

//  computeCrossingTime 

describe('computeCrossingTime', () => {
    // Formula: t* = (b0 − s0 + bs·tb + ss·ts) / (bs + ss) + 1
    // where bs = -buy.slope  (positive magnitude), ss = sell.slope (positive)

    test('symmetric cross: placedAt=0 for both', () => {
        // bs=1, ss=1 → t* = (1000−500) / 2 + 1 = 251
        const buy = makeOrder({ slope: -1n, startPrice: 1000n, placedAt: 0n });
        const sell = makeOrder({ slope: 1n, startPrice: 500n, placedAt: 0n });
        expect(computeCrossingTime(buy, sell)).toBe(251n);
    });

    test('asymmetric slopes', () => {
        // bs=3, ss=1 → t* = (2000−500) / 4 + 1 = 375 + 1 = 376
        const buy = makeOrder({ slope: -3n, startPrice: 2000n, placedAt: 0n });
        const sell = makeOrder({ slope: 1n, startPrice: 500n, placedAt: 0n });
        expect(computeCrossingTime(buy, sell)).toBe(376n);
    });

    test('non-zero placedAt offsets shift t*', () => {
        // bs=1, ss=1, tb=100, ts=200
        // t* = (1000−500 + 1*100 + 1*200) / 2 + 1 = 800/2 + 1 = 401
        const buy = makeOrder({ slope: -1n, startPrice: 1000n, placedAt: 100n });
        const sell = makeOrder({ slope: 1n, startPrice: 500n, placedAt: 200n });
        expect(computeCrossingTime(buy, sell)).toBe(401n);
    });

    test('equal startPrices placed at t=0 give t*=1', () => {
        // numerator = 0 → t* = 0/2 + 1 = 1
        const buy = makeOrder({ slope: -1n, startPrice: 500n, placedAt: 0n });
        const sell = makeOrder({ slope: 1n, startPrice: 500n, placedAt: 0n });
        expect(computeCrossingTime(buy, sell)).toBe(1n);
    });

    test('returns null when bs + ss === 0 (parallel slopes)', () => {
        // sell.slope = -1 → ss = -1 → bs + ss = 1 + (-1) = 0
        const buy = makeOrder({ slope: -1n, startPrice: 1000n, placedAt: 0n });
        const sell = makeOrder({ slope: -1n, startPrice: 500n, placedAt: 0n });
        expect(computeCrossingTime(buy, sell)).toBeNull();
    });

    test('large values do not overflow (bigint)', () => {
        const P = 10n ** 18n; // 1e18 (typical token amount)
        const buy = makeOrder({ slope: -1n, startPrice: 2n * P, placedAt: 0n });
        const sell = makeOrder({ slope: 1n, startPrice: P, placedAt: 0n });
        // t* = P / 2 + 1
        expect(computeCrossingTime(buy, sell)).toBe(P / 2n + 1n);
    });
});

// ---- pairKey 

describe('pairKey', () => {
    test('is symmetric: pairKey(a, b) === pairKey(b, a)', () => {
        expect(pairKey(1n, 5n)).toBe(pairKey(5n, 1n));
    });

    test('lower id always comes first in the key string', () => {
        expect(pairKey(3n, 7n)).toBe('3:7');
        expect(pairKey(7n, 3n)).toBe('3:7');
    });

    test('equal ids produce a key (edge case)', () => {
        expect(pairKey(4n, 4n)).toBe('4:4');
    });

    test('distinct pairs produce distinct keys', () => {
        expect(pairKey(1n, 2n)).not.toBe(pairKey(1n, 3n));
    });
});
