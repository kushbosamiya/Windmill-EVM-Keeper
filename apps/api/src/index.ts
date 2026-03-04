import 'dotenv/config';
import Database from 'better-sqlite3';
import { Contract, JsonRpcProvider } from 'ethers';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { logger, requireEnv } from '@windmill/shared';
import { WINDMILL_ABI } from '@windmill/abis';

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

type CountRow = { c: number };

function parseApiPort(raw: string | undefined): number {
    const parsed = parseInt(raw ?? '3000', 10);
    if (Number.isNaN(parsed) || parsed < 1 || parsed > 65535) {
        logger.warn({ rawPort: raw }, 'Invalid API_PORT, falling back to 3000');
        return 3000;
    }
    return parsed;
}

const RPC_URL = requireEnv('RPC_URL');
const CONTRACT_ADDRESS = requireEnv('CONTRACT_ADDRESS');
const DB_PATH = process.env['DB_PATH'] ?? './windmill.db';
const PORT = parseApiPort(process.env['API_PORT']);

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id           TEXT PRIMARY KEY,
    maker        TEXT    NOT NULL,
    buy_token    TEXT    NOT NULL,
    sell_token   TEXT    NOT NULL,
    buy_amount   TEXT    NOT NULL,
    sell_amount  TEXT    NOT NULL,
    start_price  TEXT    NOT NULL,
    slope        TEXT    NOT NULL,
    end_price    TEXT    NOT NULL,
    expiry       TEXT    NOT NULL,
    placed_at    INTEGER NOT NULL,
    status       TEXT    NOT NULL
  );
  CREATE TABLE IF NOT EXISTS trades (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    buy_order_id     TEXT    NOT NULL,
    sell_order_id    TEXT    NOT NULL,
    fill_sell        TEXT    NOT NULL,
    fill_buy         TEXT    NOT NULL,
    settlement_price TEXT    NOT NULL,
    tx_hash          TEXT    NOT NULL,
    block_number     INTEGER NOT NULL,
    block_timestamp  INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sync_state (
    id         INTEGER PRIMARY KEY CHECK (id = 1),
    last_block INTEGER NOT NULL DEFAULT 0
  );
  INSERT OR IGNORE INTO sync_state VALUES (1, 0);
`);

const stmtUpsertOrder = db.prepare(`
  INSERT INTO orders (id, maker, buy_token, sell_token, buy_amount, sell_amount,
                      start_price, slope, end_price, expiry, placed_at, status)
  VALUES (@id, @maker, @buy_token, @sell_token, @buy_amount, @sell_amount,
          @start_price, @slope, @end_price, @expiry, @placed_at, @status)
  ON CONFLICT(id) DO NOTHING
`);
const stmtCancelOrder = db.prepare(`UPDATE orders SET status = 'cancelled' WHERE id = ?`);
const stmtFillOrder = db.prepare(`UPDATE orders SET status = 'filled' WHERE id = ?`);
const stmtInsertTrade = db.prepare(`
  INSERT INTO trades (buy_order_id, sell_order_id, fill_sell, fill_buy,
                      settlement_price, tx_hash, block_number, block_timestamp)
  VALUES (@buy_order_id, @sell_order_id, @fill_sell, @fill_buy,
          @settlement_price, @tx_hash, @block_number, @block_timestamp)
`);
const stmtUpdateLastBlock = db.prepare(`UPDATE sync_state SET last_block = ? WHERE id = 1`);
const stmtGetLastBlock = db.prepare<[], { last_block: number }>(`SELECT last_block FROM sync_state WHERE id = 1`);
const stmtCountOrders = db.prepare<[], CountRow>('SELECT COUNT(*) as c FROM orders');
const stmtCountTrades = db.prepare<[], CountRow>('SELECT COUNT(*) as c FROM trades');
const stmtCountOpenOrders = db.prepare<[], CountRow>("SELECT COUNT(*) as c FROM orders WHERE status = 'open'");

const provider = new JsonRpcProvider(RPC_URL);
const contract = new Contract(CONTRACT_ADDRESS, WINDMILL_ABI, provider);

const countStatements = {
    orders: stmtCountOrders,
    trades: stmtCountTrades,
} as const;

type CountableTable = keyof typeof countStatements;

function total(table: CountableTable): number {
    return countStatements[table].get()?.c ?? 0;
}

async function processOrderPlaced(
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
    event: { log: { blockNumber: number; transactionHash: string } }
): Promise<void> {
    const block = await provider.getBlock(event.log.blockNumber);
    stmtUpsertOrder.run({
        id: orderId.toString(),
        maker: maker.toLowerCase(),
        buy_token: buyToken.toLowerCase(),
        sell_token: sellToken.toLowerCase(),
        buy_amount: buyAmount.toString(),
        sell_amount: sellAmount.toString(),
        start_price: startPrice.toString(),
        slope: slope.toString(),
        end_price: endPrice.toString(),
        expiry: expiry.toString(),
        placed_at: block?.timestamp ?? 0,
        status: 'open',
    });
}

function processOrderCancelled(orderId: bigint): void {
    stmtCancelOrder.run(orderId.toString());
}

async function processOrderMatched(
    buyOrderId: bigint,
    sellOrderId: bigint,
    fillSell: bigint,
    fillBuy: bigint,
    settlementPrice: bigint,
    _keeper: string,
    event: { log: { blockNumber: number; transactionHash: string } }
): Promise<void> {
    const block = await provider.getBlock(event.log.blockNumber);
    stmtInsertTrade.run({
        buy_order_id: buyOrderId.toString(),
        sell_order_id: sellOrderId.toString(),
        fill_sell: fillSell.toString(),
        fill_buy: fillBuy.toString(),
        settlement_price: settlementPrice.toString(),
        tx_hash: event.log.transactionHash,
        block_number: event.log.blockNumber,
        block_timestamp: block?.timestamp ?? 0,
    });
    stmtFillOrder.run(buyOrderId.toString());
    stmtFillOrder.run(sellOrderId.toString());
}

const onOrderPlacedLive = (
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
    event: { log: { blockNumber: number; transactionHash: string } }
): void => {
    void processOrderPlaced(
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
    )
        .then(() => stmtUpdateLastBlock.run(event.log.blockNumber))
        .catch((err) => logger.error({ err }, 'Error indexing OrderPlaced'));
};

const onOrderCancelledLive = (
    orderId: bigint,
    _maker: string,
    _refund: bigint,
    event: { log: { blockNumber: number } }
): void => {
    try {
        processOrderCancelled(orderId);
    } catch (err) {
        logger.error({ err, orderId: orderId.toString() }, 'Error indexing OrderCancelled');
    } finally {
        stmtUpdateLastBlock.run(event.log.blockNumber);
    }
};

const onOrderMatchedLive = (
    buyOrderId: bigint,
    sellOrderId: bigint,
    fillSell: bigint,
    fillBuy: bigint,
    settlementPrice: bigint,
    keeper: string,
    event: { log: { blockNumber: number; transactionHash: string } }
): void => {
    void processOrderMatched(buyOrderId, sellOrderId, fillSell, fillBuy, settlementPrice, keeper, event)
        .then(() => stmtUpdateLastBlock.run(event.log.blockNumber))
        .catch((err) => logger.error({ err }, 'Error indexing OrderMatched'));
};

async function replayAndSubscribe(): Promise<void> {
    const { last_block } = stmtGetLastBlock.get()!;
    const fromBlock = last_block + 1;
    logger.info({ fromBlock }, 'Replaying events');

    const orderPlacedEvents = await contract.queryFilter(contract.filters['OrderPlaced'](), fromBlock);
    for (const ev of orderPlacedEvents) {
        if (!('args' in ev)) continue;
        const args = ev.args as unknown as OrderPlacedArgs | undefined;
        if (!args) continue;
        const [orderId, maker, buyToken, sellToken, buyAmount, sellAmount, startPrice, slope, endPrice, expiry] = args;
        await processOrderPlaced(orderId, maker, buyToken, sellToken, buyAmount, sellAmount, startPrice, slope, endPrice, expiry, {
            log: { blockNumber: ev.blockNumber, transactionHash: ev.transactionHash },
        });
    }

    const orderCancelledEvents = await contract.queryFilter(contract.filters['OrderCancelled'](), fromBlock);
    for (const ev of orderCancelledEvents) {
        if (!('args' in ev)) continue;
        const args = ev.args as unknown as OrderCancelledArgs | undefined;
        if (!args) continue;
        processOrderCancelled(args[0]);
    }

    const orderMatchedEvents = await contract.queryFilter(contract.filters['OrderMatched'](), fromBlock);
    for (const ev of orderMatchedEvents) {
        if (!('args' in ev)) continue;
        const args = ev.args as unknown as OrderMatchedArgs | undefined;
        if (!args) continue;
        const [buyOrderId, sellOrderId, fillSell, fillBuy, settlementPrice, keeper] = args;
        await processOrderMatched(buyOrderId, sellOrderId, fillSell, fillBuy, settlementPrice, keeper, {
            log: { blockNumber: ev.blockNumber, transactionHash: ev.transactionHash },
        });
    }

    stmtUpdateLastBlock.run(await provider.getBlockNumber());
    logger.info('Replay complete; subscribing to live events');

    contract.on(contract.filters['OrderPlaced'](), onOrderPlacedLive);
    contract.on(contract.filters['OrderCancelled'](), onOrderCancelledLive);
    contract.on(contract.filters['OrderMatched'](), onOrderMatchedLive);
}

const app = new Hono();

app.get('/health', (c) => {
    const row = stmtGetLastBlock.get()!;
    return c.json({ ok: true, syncedBlock: row.last_block });
});

app.get('/orders', (c) => {
    const pair = c.req.query('pair');
    const status = c.req.query('status');
    const page = Math.max(1, parseInt(c.req.query('page') ?? '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') ?? '20', 10)));
    const offset = (page - 1) * limit;

    let sql = 'SELECT * FROM orders WHERE 1=1';
    const params: (string | number)[] = [];
    if (pair) {
        const [tokenA, tokenB] = pair.toLowerCase().split('-');
        if (tokenA && tokenB) {
            sql += ' AND ((buy_token = ? AND sell_token = ?) OR (buy_token = ? AND sell_token = ?))';
            params.push(tokenA, tokenB, tokenB, tokenA);
        }
    }
    if (status) {
        sql += ' AND status = ?';
        params.push(status);
    }
    sql += ' ORDER BY id DESC LIMIT ? OFFSET ?';
    params.push(limit, offset);

    return c.json({ orders: db.prepare(sql).all(...params), page, limit });
});

app.get('/orders/:id', (c) => {
    const id = c.req.param('id');
    if (!/^\d+$/.test(id)) return c.json({ error: 'invalid id' }, 400);
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
    if (!order) return c.json({ error: 'not found' }, 404);
    return c.json(order);
});

app.get('/trades', (c) => {
    const pair = c.req.query('pair');
    const page = Math.max(1, parseInt(c.req.query('page') ?? '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') ?? '20', 10)));
    const offset = (page - 1) * limit;

    let sql: string;
    let params: (string | number)[];
    if (pair) {
        const [tokenA, tokenB] = pair.toLowerCase().split('-');
        if (tokenA && tokenB) {
            sql = `SELECT t.* FROM trades t
                   JOIN orders ob ON ob.id = t.buy_order_id
                   JOIN orders os ON os.id = t.sell_order_id
                   WHERE (ob.buy_token = ? AND ob.sell_token = ?)
                      OR (ob.buy_token = ? AND ob.sell_token = ?)
                   ORDER BY t.id DESC LIMIT ? OFFSET ?`;
            params = [tokenA, tokenB, tokenB, tokenA, limit, offset];
        } else {
            sql = 'SELECT * FROM trades ORDER BY id DESC LIMIT ? OFFSET ?';
            params = [limit, offset];
        }
    } else {
        sql = 'SELECT * FROM trades ORDER BY id DESC LIMIT ? OFFSET ?';
        params = [limit, offset];
    }
    return c.json({ trades: db.prepare(sql).all(...params), page, limit });
});

app.get('/metrics', (c) => {
    const open = stmtCountOpenOrders.get()?.c ?? 0;
    return c.json({ totalOrders: total('orders'), openOrders: open, totalTrades: total('trades') });
});

const server = serve({ fetch: app.fetch, port: PORT }, () => {
    logger.info({ port: PORT }, 'Windmill API listening');
});

let shuttingDown = false;

async function gracefulShutdown(reason: string, exitCode = 0): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ reason }, 'Shutting down API');

    contract.off(contract.filters['OrderPlaced'](), onOrderPlacedLive);
    contract.off(contract.filters['OrderCancelled'](), onOrderCancelledLive);
    contract.off(contract.filters['OrderMatched'](), onOrderMatchedLive);

    await new Promise<void>((resolve) => {
        server.close(() => resolve());
    });

    db.close();
    process.exit(exitCode);
}

replayAndSubscribe().catch((err) => {
    logger.error({ err }, 'Indexer failed to start');
    void gracefulShutdown('replayAndSubscribe failed', 1);
});

process.once('SIGINT', () => {
    void gracefulShutdown('SIGINT');
});
process.once('SIGTERM', () => {
    void gracefulShutdown('SIGTERM');
});
